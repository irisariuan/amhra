import { serverLocked } from "../../lib/serverSetting";
import type { Resource } from "../../lib/custom";
import { LoadDropped } from "../../lib/voice/loading";
import { followLoading } from "../../lib/voice/stallWatch";
import { type Command } from "../../lib/interaction";
import { MessageFlags, SlashCommandBuilder } from "discord.js";
import {
	ensureVoiceConnection,
	getAudioPlayer,
} from "../../lib/voice/core";
import { languageText } from "../../lib/language";
import { misc } from "../../lib/misc";
import { botForCaller } from "../../lib/voice/callerBot";
import { topUpRadio } from "../../lib/voice/suggest";

/**
 * Radio mode: keep playing songs picked from what this server and the people
 * in the voice channel listen to, with new releases from artists they like.
 * Started with nothing playing, it picks the first song itself.
 */
export default {
	data: new SlashCommandBuilder()
		.setName("radio")
		.setDescription(
			"Keep playing songs picked from what you and this server listen to",
		)
		.addBooleanOption((option) =>
			option
				.setName("enabled")
				.setDescription("Turn radio on or off; switches it if left empty")
				.setRequired(false),
		),
	async execute({ interaction, client, language }) {
		if (!interaction.guild)
			return await interaction.reply({
				content: languageText("server_only_command", language),
			});
		// A web admin's lock holds the server's starting choice in place.
		if (serverLocked(interaction.guild.id, "radio"))
			return await interaction.reply({
				content: languageText("setting_locked", language),
				flags: MessageFlags.Ephemeral,
			});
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
		// A helper still to come has no radio on yet; the main bot's, in another channel, is not theirs
		const existing = bot.wantsHelper
			? null
			: getAudioPlayer(client, interaction.guild.id, null, language, { createPlayer: false });
		const wanted =
			interaction.options.getBoolean("enabled") ??
			!existing?.customSetting.autoSuggest;

		if (!wanted) {
			if (bot.wantsHelper)
				return await interaction.reply({ content: languageText("not_same_voice", language) });
			if (existing) {
				existing.customSetting.autoSuggest = false;
				existing.settleWait();
			}
			return await interaction.reply({
				content: languageText("radio_off", language),
			});
		}

		await interaction.deferReply();
		if (!(await bot.bring()))
			return interaction.editReply(languageText("no_free_helper", language));
		const connection = ensureVoiceConnection(interaction);
		const player = getAudioPlayer(
			client,
			interaction.guild.id,
			interaction.channel,
			language,
			{ createPlayer: true },
		);
		if (!player || !connection) {
			return interaction.editReply(misc.errorMessageObj(language));
		}
		connection.subscribe(player);
		player.customSetting.autoSuggest = true;

		// Something is on: the radio takes over once the queue runs out
		if (player.busy) {
			void topUpRadio(player);
			return interaction.editReply(languageText("radio_on", language));
		}

		// Nothing is on: pick the first song from the listening history
		if (!player.upNext && !(await topUpRadio(player))) {
			return interaction.editReply(languageText("radio_no_history", language));
		}
		const item = player.shiftQueue();
		const loading = item && player.load(item, { told: true });
		const answered = followLoading(player, language, (content) =>
			interaction.editReply({ content, flags: ["SuppressEmbeds"], allowedMentions: { parse: [] } }),
		);
		let resource: Resource | null = null;
		try {
			resource = await loading;
			// Before anything else is waited for: a stop in between would miss it
			if (resource) player.playResource(resource);
		} catch (error) {
			// Skipped, stopped, or another song went first: the radio is on all the same
			await answered();
			if (error instanceof LoadDropped) return interaction.editReply(languageText("radio_on", language));
			throw error;
		} finally {
			await answered();
		}
		if (!resource) {
			return interaction.editReply(misc.errorMessageObj(language));
		}
		return interaction.editReply({
			content: languageText("radio_started", language, {
				title: resource.title,
				url: resource.url,
			}),
			flags: ["SuppressEmbeds"],
		});
	},
} as Command<SlashCommandBuilder>;
