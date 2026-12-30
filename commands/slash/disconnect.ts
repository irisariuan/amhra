import { SlashCommandBuilder } from "discord.js";
import {
	destroyAudioPlayer,
	disconnectConnection,
	getConnection,
} from "../../lib/voice/core";
import { withoutVoiceScope } from "../../lib/fleet/scope";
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
			sentAway(connection);
			disconnectConnection(connection);
			// Its player goes with it, before the reply: by the time that is out,
			// someone may have brought the bot back. A helper's has gone already.
			if (!connection.helper) withoutVoiceScope(() => destroyAudioPlayer(client, connection.guildId));
			await interaction.reply({
				content: languageText("disconnected", language),
			});
		} else {
			await interaction.reply({
				content: languageText("not_connected", language),
			});
		}
	},
} as Command<SlashCommandBuilder>;
