import type { Command } from "../../lib/interaction";

import { SlashCommandBuilder } from "discord.js";
import { requireBotAdmin } from "../../lib/auth/botAdmin";
import { languageText } from "../../lib/language";
import { globalApp } from "../../lib/misc";

/**
 * Stops and clears the player in every guild at once.
 *
 * That cuts off everyone listening in every server the bot is in, so it is
 * gated like /restart: only a Discord user whose linked account is an Amhra
 * admin may run it. Anyone who only needs their own server's player back
 * has /forcereset, which touches nothing else.
 */
export default {
	data: new SlashCommandBuilder()
		.setName("superreset")
		.setDescription("Reset all the players (admin only)"),
	async execute({ interaction, client, language }) {
		const account = await requireBotAdmin(interaction, language);
		if (!account) return;

		const playing = client.player.size;
		client.clearPlayers();
		globalApp.important(
			`Super reset by account ${account.id} (Discord ${interaction.user.id}), cleared ${playing} player(s)`,
		);
		await interaction.reply({
			content: languageText("super_reset", language),
		});
	},
} as Command<SlashCommandBuilder>;
