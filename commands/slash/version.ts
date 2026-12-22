import type { Command } from "../../lib/interaction";

import { SlashCommandBuilder } from "discord.js";
import { languageText } from "../../lib/language";
import { runningSha, versionLabel } from "../../lib/version";

export default {
	data: new SlashCommandBuilder()
		.setName("version")
		.setDescription("Show the current version of the bot"),
	async execute({ interaction, language }) {
		await interaction.reply(
			languageText("current_version", language, {
				version: versionLabel(runningSha()),
			}),
		);
	},
} as Command<SlashCommandBuilder>;
