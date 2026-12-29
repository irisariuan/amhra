import { SlashCommandBuilder } from "discord.js";
import { EmbedBuilder } from "discord.js";
import { getAudioPlayer, songToString } from "../../lib/voice/core";
import type { Command } from "../../lib/interaction";
import { loadingEmoji } from "../../lib/loadingEmoji";
import { loadingText } from "../../lib/voice/stallWatch";
import { languageText } from "../../lib/language";
import { queueOf, queueOption, respondQueues } from "../../lib/voice/queueOption";

export default {
	data: new SlashCommandBuilder()
		.setName("nowplaying")
		.setDescription("Show the song playing")
		.addIntegerOption(queueOption()),
	async autocomplete({ interaction, client, language }) {
		return respondQueues(interaction, client, language);
	},
	async execute({ interaction, client, language }) {
		if (!interaction.guildId)
			return await interaction.reply({
				content: languageText("server_only_command", language),
			});

		const player = getAudioPlayer(
			client,
			interaction.guildId,
			interaction.channel,
			language,
			{ createPlayer: false, queue: queueOf(interaction) },
		);
		if (!player)
			return interaction.reply({
				content: languageText("not_playing", language),
			});
		const loading = player.shownLoading();
		if (loading) {
			return interaction.reply({
				content: loadingText(loading, language, loadingEmoji()),
				flags: ["SuppressEmbeds"],
				allowedMentions: { parse: [] },
			});
		}
		if (!player.nowPlaying)
			return interaction.reply({
				content: languageText("not_playing", language),
			});
		const stalled = player.isPlaying && player.stall.shown(Date.now()) !== null;
		const currentPos = player.getCurrentSongPosition();
		await interaction.reply({
			embeds: [
				new EmbedBuilder()
					.setTitle(languageText("now_playing_label", language))
					.setDescription(
						songToString(
							player.nowPlaying,
							undefined,
							currentPos === null
								? undefined
								: Math.round(currentPos / 1000),
						) + (stalled ? `\n-# ${loadingEmoji()} ${languageText("stalled_short", language)}` : ""),
					),
			],
		});
	},
} as Command<SlashCommandBuilder>;
