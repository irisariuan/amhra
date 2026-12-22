import { SlashCommandBuilder } from "discord.js";
import {
	destroyAudioPlayer,
	disconnectConnection,
	getConnection,
} from "../../lib/voice/core";
import { sentAway } from "../../lib/voice/seatLoss";
import type { Command } from "../../lib/interaction";
import { languageText } from "../../lib/language";
import { djRefused, guildMemberOf } from "../../lib/moderation";

export default {
	data: new SlashCommandBuilder()
		.setName("disconnect")
		.setDescription("Disconnect the bot"),
	async execute({ interaction, client, language }) {
		// Stops everyone's music, so where only DJs stop it, only DJs disconnect
		if (interaction.guildId && djRefused(interaction.guildId, guildMemberOf(interaction.guild, interaction.user))) {
			return interaction.reply({ content: languageText("dj_only_command", language) });
		}
		const connection = getConnection(interaction.guildId);
		if (connection) {
			// First: the discord.js path forgets its channel once disconnected
			sentAway(connection);
			disconnectConnection(connection);
			await interaction.reply({
				content: languageText("disconnected", language),
			});
			if (!interaction.guildId) return;
			//also destroy the audio player if there is one
			destroyAudioPlayer(client, interaction.guildId);
		} else {
			await interaction.reply({
				content: languageText("not_connected", language),
			});
		}
	},
} as Command<SlashCommandBuilder>;
