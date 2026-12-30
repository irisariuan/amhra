import { ContextMenuCommandBuilder, ApplicationCommandType } from "discord.js";
import {
	destroyAudioPlayer,
	disconnectConnection,
	getConnection,
} from "../../lib/voice/core";
import { withoutVoiceScope } from "../../lib/fleet/scope";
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
} as Command<ContextMenuCommandBuilder>;
