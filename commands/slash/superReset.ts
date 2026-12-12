import type { Command } from "../../lib/interaction";

import { SlashCommandBuilder } from "discord.js";
import { getAccountByDiscordId } from "../../lib/auth/discord";
import { Permission, hasPermission } from "../../lib/db/account";
import { languageText } from "../../lib/language";

/**
 * Stops and clears the players in every server, so only the bot's admins may
 * run it. Like /restart, this checks the caller's dashboard account, not their
 * Discord server permissions: a server's owner does not run this bot.
 */
export default {
	data: new SlashCommandBuilder()
		.setName("superreset")
		.setDescription("Reset all the players (admin only)"),
	async execute({ interaction, client, language }) {
		const account = await getAccountByDiscordId(interaction.user.id).catch(
			() => null,
		);
		if (!account) {
			return interaction.reply({
				content: languageText("super_reset_not_linked", language),
				ephemeral: true,
			});
		}
		if (!hasPermission(account, Permission.Admin)) {
			return interaction.reply({
				content: languageText("super_reset_not_admin", language),
				ephemeral: true,
			});
		}
		client.clearPlayers();
		await interaction.reply({ content: languageText("super_reset", language) });
	},
} as Command<SlashCommandBuilder>;
