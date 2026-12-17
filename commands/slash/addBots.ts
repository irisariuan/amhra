import {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	MessageFlags,
	PermissionFlagsBits,
	SlashCommandBuilder,
} from "discord.js";
import type { Command } from "../../lib/interaction";
import { languageText } from "../../lib/language";
import { globalApp } from "../../lib/misc";
import { helperInvite, runningFleet } from "../../lib/fleet/fleet";
import { helperConfigs, tokenUserId } from "../../lib/fleet/helpers";

/** Discord allows five link buttons a row and five rows a message. */
const PER_ROW = 5;
const MAX_BUTTONS = 25;

/**
 * /addbots: an invite button for every helper bot not in this server yet.
 *
 * A bot cannot add another bot by itself: Discord only adds one when a person
 * with Manage Server opens its invite and presses Authorize. So this hands
 * them the links, and the command is limited to the people who can use them.
 */
export default {
	data: new SlashCommandBuilder()
		.setName("addbots")
		.setDescription("Invite the helper bots, so music can play in several voice channels at once")
		.setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
		.setDMPermission(false),
	async execute({ interaction, language }) {
		if (!interaction.guildId || !interaction.inGuild()) {
			return interaction.reply({ content: languageText("server_only_command", language) });
		}
		// Server owners can hand the command to anyone in Integrations, but
		// the invites would only fail for them, so this holds regardless.
		if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
			return interaction.reply({
				content: languageText("add_bots_no_permission", language),
				flags: MessageFlags.Ephemeral,
			});
		}
		let configs: { id: string; token: string }[] = [];
		try {
			configs = await helperConfigs();
		} catch (error) {
			globalApp.err("Could not read the helper bots:", error);
		}
		if (!configs.length) {
			return interaction.reply({ content: languageText("no_helpers", language), flags: MessageFlags.Ephemeral });
		}
		const status = new Map((runningFleet()?.status() ?? []).map((bot) => [bot.id, bot]));
		const missing = configs
			.map((config) => {
				const bot = status.get(config.id);
				const userId = bot?.userId ?? tokenUserId(config.token);
				return userId ? { userId, name: bot?.username ?? null, here: bot?.guildIds.includes(interaction.guildId) ?? false } : null;
			})
			.filter((helper): helper is { userId: string; name: string | null; here: boolean } => !!helper && !helper.here);
		if (!missing.length) {
			return interaction.reply({ content: languageText("helpers_all_here", language), flags: MessageFlags.Ephemeral });
		}
		const buttons = missing.slice(0, MAX_BUTTONS).map((helper, index) =>
			new ButtonBuilder()
				.setStyle(ButtonStyle.Link)
				.setURL(helperInvite(helper.userId, interaction.guildId))
				.setLabel(helper.name ?? languageText("helper_label", language, { n: index + 1 })),
		);
		const rows: ActionRowBuilder<ButtonBuilder>[] = [];
		for (let i = 0; i < buttons.length; i += PER_ROW) {
			rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(i, i + PER_ROW)));
		}
		await interaction.reply({
			content: languageText("add_bots", language, { count: missing.length }),
			components: rows,
			flags: MessageFlags.Ephemeral,
		});
	},
} as Command<SlashCommandBuilder>;
