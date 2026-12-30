import {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	ComponentType,
	MessageFlags,
	SlashCommandBuilder,
} from "discord.js";
import {
	getAudioPlayer,
	getBotVoiceChannel,
	getConnection,
} from "../../lib/voice/core";
import { type Command } from "../../lib/interaction";
import { languageText } from "../../lib/language";
import { logger } from "../../lib/log/logger";
import { queueOf, queueOption, respondQueues } from "../../lib/voice/queueOption";
import { commandRefusal, guildMemberOf, mayPress, memberIsDj } from "../../lib/moderation";
import { planSkip } from "../../lib/moderationPlan";
import { modLog } from "../../lib/modLog";
import { serverValue } from "../../lib/serverSetting";
import { sameVideo } from "../../lib/youtube";

const log = logger("commands");

const VOTE_BUTTON_ID = "skip_vote";

export default {
	data: new SlashCommandBuilder()
		.setName("skip")
		.setDescription("Skip the song")
		.addBooleanOption((option) =>
			option
				.setName("force")
				.setDescription("Force skip the song (no vote)")
				.setRequired(false),
		)
		.addIntegerOption((option) =>
			option
				.setName("amount")
				.setDescription("The number of songs to skip")
				.setRequired(false)
				.setMinValue(1),
		)
		.addIntegerOption(queueOption()),
	async autocomplete({ interaction, client, language }) {
		return respondQueues(interaction, client, language);
	},
	async execute({ interaction, client, language }) {
		if (!interaction.guild)
			return await interaction.reply({
				content: languageText("server_only_command", language),
			});
		if (
			!interaction.member ||
			!("voice" in interaction.member) ||
			!interaction.member.voice.channel
		)
			return await interaction.reply({
				content: languageText("user_not_in_voice", language),
			});
		const botVoiceChannel = getBotVoiceChannel(interaction.guild, client);
		const connection = getConnection(interaction.guild.id);
		if (
			botVoiceChannel &&
			connection &&
			interaction.member.voice.channel.id !== botVoiceChannel.id
		) {
			return await interaction.reply({
				content: languageText("not_same_voice", language),
			});
		}
		const amount = interaction.options.getInteger("amount") ?? 1;
		const force = interaction.options.getBoolean("force") ?? false;
		const player = getAudioPlayer(
			client,
			interaction.guild.id,
			interaction.channel,
			language,
			{ createPlayer: false, queue: queueOf(interaction) },
		);
		if (!player || !player.busy)
			return await interaction.reply(
				languageText("not_playing", language),
			);
		// Whether it goes through now, to a vote, or not at all (lib/moderationPlan.ts)
		const guildId = interaction.guild.id;
		const djOnly = serverValue(guildId, "djOnly") === true;
		// Only those who may vote count towards how many votes it takes
		const listeners =
			botVoiceChannel?.members.filter(
				(member) => !member.user.bot && !commandRefusal(guildId, member.id, "skip", language, null, member),
			).size ?? 1;
		const plan = planSkip({
			dj: memberIsDj(guildMemberOf(interaction.guild, interaction.user)),
			force,
			djOnly,
			listeners,
			percent: serverValue(guildId, "voteSkipPercent") ?? 50,
		});
		if (plan.kind === "refuse") {
			return await interaction.reply({ content: languageText("dj_only_skip", language) });
		}
		const upNow = () => player.loading ?? player.nowPlaying;
		const skipping = upNow();
		const message = await interaction.deferReply({ withResponse: true });
		if (botVoiceChannel?.members && plan.kind === "vote") {
			const requiredAmount = plan.needed;
			const skipAmount = Math.min(player.queue.length + 1, amount);
			const voteRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
				new ButtonBuilder()
					.setCustomId(VOTE_BUTTON_ID)
					.setLabel(languageText("skip_label", language))
					.setStyle(ButtonStyle.Primary),
			);
			await interaction.editReply({
				content: languageText("skip_vote", language, {
					requiredAmount,
					skipAmount,
				}),
				components: [voteRow],
			});
			if (!message.resource?.message) throw new Error("No message found");
			// Asking to skip is the asker's own vote
			const voters = new Set<string>([interaction.user.id]);
			try {
				const collector =
					message.resource.message.createMessageComponentCollector({
						componentType: ComponentType.Button,
						// A vote is a skip too
						filter: mayPress("skip", language),
						time: 15 * 1000,
					});
				await new Promise<void>((resolve, reject) => {
					collector.on("collect", async (button) => {
						if (button.customId !== VOTE_BUTTON_ID) return;
						if (
							button.user.bot ||
							!botVoiceChannel.members.has(button.user.id)
						) {
							return await button.reply({
								content: languageText(
									"skip_vote_not_in_voice",
									language,
								),
								flags: MessageFlags.Ephemeral,
							});
						}
						if (voters.has(button.user.id)) {
							return await button.reply({
								content: languageText(
									"skip_vote_already",
									language,
								),
								flags: MessageFlags.Ephemeral,
							});
						}
						voters.add(button.user.id);
						if (voters.size >= requiredAmount) {
							collector.stop("passed");
							await button.update({ components: [] });
							return resolve();
						}
						await button.update({
							content: languageText("skip_vote_progress", language, {
								requiredAmount,
								skipAmount,
								votes: voters.size,
							}),
							components: [voteRow],
						});
					});
					collector.on("end", (_collected, reason) => {
						if (reason !== "passed") reject();
					});
				});
				// The same song may have gone from loading to playing meanwhile
				if (player.skipUnderway || !sameVideo(skipping?.url, upNow()?.url)) {
					log.info("Skip vote dropped: the song changed", { guild: player.guildId });
					return await interaction.editReply({
						content: languageText(
							"skip_vote_fail_song_changed",
							language,
						),
						components: [],
					});
				}
				await interaction.followUp(
					languageText("skip_vote_success", language),
				);
				modLog(guildId, "vote_skipped", {
					title: skipping?.title ?? undefined,
					url: skipping?.url,
					detail: `${voters.size}/${listeners}`,
				});
			} catch {
				return await interaction.editReply({
					content: languageText("skip_vote_fail", language),
					components: [],
				});
			}
		} else {
			// Someone else skipped it a moment ago, or it ended: the song that
			// follows is not the one this was about
			if (player.skipUnderway || !sameVideo(skipping?.url, upNow()?.url)) {
				return await interaction.editReply({ content: languageText("skip_already", language) });
			}
			modLog(guildId, "skipped", {
				userId: interaction.user.id,
				by: interaction.user.username,
				title: skipping?.title ?? undefined,
				url: skipping?.url,
			});
		}
		player.stop();
		const queueSize = player.queue.length;
		if (amount > 1) {
			player.queue.splice(0, amount - 1);
		}
		await interaction.editReply({
			content: languageText("skip_song", language, {
				amount: Math.min(queueSize + 1, amount),
			}),
		});
	},
} as Command<SlashCommandBuilder>;
