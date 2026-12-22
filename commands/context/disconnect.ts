import { ContextMenuCommandBuilder, ApplicationCommandType } from "discord.js";
import {
	destroyAudioPlayer,
	disconnectConnection,
	getConnection,
} from "../../lib/voice/core";
import { sentAway } from "../../lib/voice/seatLoss";
import type { Command } from "../../lib/interaction";
import { languageText } from "../../lib/language";

export default {
	data: new ContextMenuCommandBuilder()
		.setName("disconnect")
		.setType(ApplicationCommandType.User),
	async execute({ interaction, client, language }) {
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
} as Command<ContextMenuCommandBuilder>;
