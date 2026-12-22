import {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	ComponentType,
	MessageFlags,
	PermissionFlagsBits,
	SlashCommandBuilder,
} from "discord.js";
import type { Command } from "../../lib/interaction";
import { languageText } from "../../lib/language";
import { logger } from "../../lib/log/logger";
import { helperInvite, runningFleet } from "../../lib/fleet/fleet";
import { helperConfigs, tokenUserId } from "../../lib/fleet/helpers";

const log = logger("commands");

/**
 * Discord allows five buttons a row and five rows a message. Four rows hold
 * bots and the last holds the page buttons, when there is more than a page.
 */
const PER_ROW = 5;
const PER_PAGE = 20;
/** How long the page buttons answer */
const PAGES_MS = 10 * 60_000;

interface HelperEntry {
	userId: string;
	name: string | null;
	here: boolean;
}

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
			log.error("Could not read the helper bots", { error });
		}
		if (!configs.length) {
			return interaction.reply({ content: languageText("no_helpers", language), flags: MessageFlags.Ephemeral });
		}
		const status = new Map((runningFleet()?.status() ?? []).map((bot) => [bot.id, bot]));
		const guildId = interaction.guildId;
		const helpers = configs
			.map((config): HelperEntry | null => {
				const bot = status.get(config.id);
				const userId = bot?.userId ?? tokenUserId(config.token);
				return userId ? { userId, name: bot?.username ?? null, here: bot?.guildIds.includes(guildId) ?? false } : null;
			})
			.filter((helper): helper is HelperEntry => !!helper);
		const missing = helpers.filter((helper) => !helper.here).length;
		const pages = Math.max(1, Math.ceil(helpers.length / PER_PAGE));
		const content = missing
			? languageText("add_bots", language, { count: missing })
			: languageText("helpers_all_here", language);

		// Every helper, so the ones already here show as added rather than vanish.
		const render = (page: number) => {
			const rows: ActionRowBuilder<ButtonBuilder>[] = [];
			const onPage = helpers.slice(page * PER_PAGE, (page + 1) * PER_PAGE);
			const buttons = onPage.map((helper, i) => {
				const n = page * PER_PAGE + i + 1;
				const name = helper.name ?? languageText("helper_label", language, { n });
				return helper.here
					? new ButtonBuilder()
							.setStyle(ButtonStyle.Secondary)
							.setCustomId(`addbots-added-${n}`)
							.setLabel(languageText("helper_added_label", language, { name }))
							.setDisabled(true)
					: new ButtonBuilder()
							.setStyle(ButtonStyle.Link)
							.setURL(helperInvite(helper.userId, guildId))
							.setLabel(name);
			});
			for (let i = 0; i < buttons.length; i += PER_ROW) {
				rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(i, i + PER_ROW)));
			}
			if (pages > 1) {
				rows.push(
					new ActionRowBuilder<ButtonBuilder>().addComponents(
						new ButtonBuilder()
							.setCustomId("addbots-prev")
							.setLabel(languageText("previous_page_label", language))
							.setStyle(ButtonStyle.Primary)
							.setDisabled(page <= 0),
						new ButtonBuilder()
							.setCustomId("addbots-page")
							.setLabel(languageText("add_bots_page", language, { page: page + 1, pages }))
							.setStyle(ButtonStyle.Secondary)
							.setDisabled(true),
						new ButtonBuilder()
							.setCustomId("addbots-next")
							.setLabel(languageText("next_page_label", language))
							.setStyle(ButtonStyle.Primary)
							.setDisabled(page >= pages - 1),
					),
				);
			}
			return rows;
		};

		let page = 0;
		const reply = await interaction.reply({
			content,
			components: render(page),
			flags: MessageFlags.Ephemeral,
			withResponse: true,
		});
		const message = reply.resource?.message;
		if (pages <= 1 || !message) return;
		const collector = message.createMessageComponentCollector({
			componentType: ComponentType.Button,
			time: PAGES_MS,
			filter: (press) => press.user.id === interaction.user.id,
		});
		collector.on("collect", async (press) => {
			page = Math.max(0, Math.min(pages - 1, page + (press.customId === "addbots-next" ? 1 : -1)));
			await press.update({ content, components: render(page) }).catch(() => {});
		});
		// Once the buttons stop answering, show them as off
		collector.on("end", async () => {
			const rows = render(page);
			for (const button of rows[rows.length - 1].components) button.setDisabled(true);
			await interaction.editReply({ content, components: rows }).catch(() => {});
		});
	},
} as Command<SlashCommandBuilder>;
