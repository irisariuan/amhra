import { type Command } from "../../lib/interaction";

import { SlashCommandBuilder } from "discord.js";
import { languageText } from "../../lib/language";
import { misc } from "../../lib/misc";
import { searchYouTube } from "../../lib/youtube";
import {
	ensureVoiceConnection,
	callerKey,
	getAudioPlayer,
	isPlaylist,
	isVideo,
} from "../../lib/voice/core";
import {
	discordTime,
	schedulesFrom,
	requestSchedule,
	respondToSchedule,
} from "../../lib/voice/schedule";
import { botForCaller } from "../../lib/voice/callerBot";
import { parseScheduleTime } from "../../lib/voice/schedulePlan";
import { djRefused, guildMemberOf } from "../../lib/moderation";
import { indexChoices } from "../../lib/autocompletePlan";
import { noteSeen, placeNow } from "../../lib/voice/seenList";
import {
	queueOf,
	queueOption,
	respondQueues,
	typingQueue,
} from "../../lib/voice/queueOption";

/** The voice channel the caller is in, if any. */
function channelOf({ member }: { member: unknown }): string | null {
	return (member as { voice?: { channelId?: string | null } } | null)?.voice?.channelId ?? null;
}

export default {
	data: new SlashCommandBuilder()
		.setName("schedule")
		.setDescription("Schedule a video to cut in at a set time")
		.addSubcommand((sub) =>
			sub
				.setName("add")
				.setDescription(
					"Schedule a video to cut in, premieres are timed automatically",
				)
				.addStringOption((opt) =>
					opt
						.setName("search")
						.setDescription("A video link or a search on YouTube")
						.setRequired(true),
				)
				.addStringOption((opt) =>
					opt
						.setName("time")
						.setDescription(
							"10m, 1h30m, 21:30, 2026-10-22 21:30 or a Discord timestamp; leave empty for a premiere",
						),
				)
				.addIntegerOption(
					queueOption("The queue to cut in on, 1 if left empty; a new number starts another queue"),
				),
		)
		.addSubcommand((sub) =>
			sub.setName("list").setDescription("Show what is scheduled"),
		)
		.addSubcommand((sub) =>
			sub
				.setName("cancel")
				.setDescription("Cancel a scheduled play")
				.addIntegerOption((opt) =>
					opt
						.setName("index")
						.setDescription("The number shown by /schedule list")
						.setMinValue(1)
						.setRequired(true)
						.setAutocomplete(true),
				),
		),
	async autocomplete({ interaction, client, language }) {
		if (typingQueue(interaction))
			return respondQueues(interaction, client, language, { offerNew: true });
		// Otherwise it is cancel's "index"
		const entries = interaction.guild ? schedulesFrom(interaction.guild, channelOf(interaction)) : [];
		const labels = entries.map(
			(entry) => entry.title + (entry.premiere ? languageText("schedule_premiere_tag", language) : ""),
		);
		noteSeen(interaction.user.id, `schedule:${interaction.guildId}`, entries.map((entry) => entry.id));
		return interaction.respond(indexChoices(labels, interaction.options.getFocused()));
	},
	async execute({ interaction, client, language }) {
		if (!interaction.guild)
			return await interaction.reply({
				content: languageText("server_only_command", language),
			});
		const guildId = interaction.guild.id;
		const subcommand = interaction.options.getSubcommand(true);

		if (subcommand === "list") {
			const entries = schedulesFrom(interaction.guild, channelOf(interaction));
			if (!entries.length)
				return interaction.reply(languageText("schedule_empty", language));
			const lines = entries.map((entry, i) =>
				languageText("schedule_list_item", language, {
					index: i + 1,
					title: entry.title,
					url: entry.url,
					premiere:
						(entry.premiere ? languageText("schedule_premiere_tag", language) : "") +
						(entry.queue !== 1
							? languageText("schedule_queue_tag", language, { queue: entry.queue })
							: ""),
					...discordTime(entry.at),
				}),
			);
			return interaction.reply({
				content: [languageText("schedule_list_header", language), ...lines].join("\n"),
				flags: ["SuppressEmbeds"],
			});
		}

		if (subcommand === "cancel") {
			const index = interaction.options.getInteger("index", true);
			const entries = schedulesFrom(interaction.guild, channelOf(interaction));
			// One may have started, or been cancelled, since they were shown the list
			const entry = entries[placeNow(interaction.user.id, `schedule:${guildId}`, index - 1, entries.map(({ id }) => id))];
			if (
				!entry ||
				!(await respondToSchedule(
					guildId,
					entry.id,
					"cancelled",
					interaction.user.displayName,
				))
			) {
				return interaction.reply(
					languageText("schedule_not_found", language, { index }),
				);
			}
			return interaction.reply(
				languageText("schedule_cancelled", language, {
					title: entry.title,
					by: interaction.user.displayName,
				}),
			);
		}

		// It cuts in on what plays, as skipping at once does
		if (djRefused(guildId, guildMemberOf(interaction.guild, interaction.user))) {
			return interaction.reply({ content: languageText("dj_only_command", language) });
		}

		// add: the same voice checks as /play, since the bot joins to wait
		if (
			!interaction.member ||
			!("voice" in interaction.member) ||
			!interaction.member.voice.channel
		)
			return await interaction.reply({
				content: languageText("user_not_in_voice", language),
			});
		const bot = botForCaller(client, interaction.guild, interaction.member.voice.channel, language);
		if ("refusal" in bot) return await interaction.reply({ content: bot.refusal });

		const input = interaction.options.getString("search", true);
		const timeInput = interaction.options.getString("time");
		let at: number | null = null;
		if (timeInput) {
			at = parseScheduleTime(timeInput, Date.now());
			if (at === null)
				return interaction.reply(languageText("schedule_bad_time", language));
			if (at <= Date.now())
				return interaction.reply(languageText("schedule_past_time", language));
		}
		if (isPlaylist(input))
			return interaction.reply(languageText("schedule_video_only", language));
		const queue = queueOf(interaction);

		await interaction.deferReply();

		let url = input;
		if (!isVideo(input)) {
			const results = await searchYouTube(input);
			if (!results[0])
				return interaction.editReply(
					languageText("schedule_not_found_video", language),
				);
			url = results[0].url;
		}

		// A helper that comes for this is there first: the schedule is on it
		if (!(await bot.bring()))
			return interaction.editReply(languageText("no_free_helper", language));

		const result = await requestSchedule({
			guildId,
			voiceKey: callerKey(guildId),
			url,
			at,
			channelId: interaction.channelId,
			createdBy: interaction.user.displayName,
			language,
			queue,
		});
		if ("error" in result) {
			const key = {
				not_found: "schedule_not_found_video",
				need_time: "schedule_need_time",
				past: "schedule_past_time",
				left: "not_connected",
			}[result.error];
			return interaction.editReply(languageText(key, language));
		}

		// Joined now rather than at the time: the bot waits in the channel,
		// and leaving it is what clears the schedule
		const connection = ensureVoiceConnection(interaction);
		const player = getAudioPlayer(client, guildId, interaction.channel, language);
		if (!connection || !player) {
			await respondToSchedule(guildId, result.entry.id, "cancelled", "join failed");
			return interaction.editReply(misc.errorMessageObj(language));
		}

		const { entry } = result;
		return interaction.editReply({
			content: languageText(
				entry.premiere && at === null ? "schedule_premiere_added" : "schedule_added",
				language,
				{ title: entry.title, url: entry.url, ...discordTime(entry.at) },
			),
		});
	},
} as Command<SlashCommandBuilder>;
