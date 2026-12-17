import type { Command } from "../../lib/interaction";

import { SlashCommandBuilder } from "discord.js";
import { getAccountByDiscordId } from "../../lib/auth/discord";
import { Permission, hasPermission } from "../../lib/db/account";
import { readDeployState } from "../../lib/deploy";
import { languageText } from "../../lib/language";
import {
	cancelMaintenance,
	currentWindow,
	hasUpdate,
	scheduleMaintenance,
} from "../../lib/maintenance";
import { globalApp } from "../../lib/misc";

/**
 * Schedules a one-off maintenance window, or cancels or shows one.
 *
 * In the window the bot goes offline, puts in whatever release is staged
 * (listened to or not), and comes back when it ends. Servers using the bot
 * are told ten minutes before (lib/maintenance.ts). A repeating window is set
 * with `MAINTENANCE` in data/setting.json instead. Admin only, gated like
 * /restart.
 */
export default {
	data: new SlashCommandBuilder()
		.setName("maintenance")
		.setDescription("Schedule time for the bot to go offline and update (admin only)")
		.addSubcommand((sub) =>
			sub
				.setName("schedule")
				.setDescription("Go offline to update after a while, telling servers first")
				.addIntegerOption((o) =>
					o.setName("in").setDescription("Minutes from now").setMinValue(0).setMaxValue(60 * 24 * 7).setRequired(true),
				)
				.addIntegerOption((o) =>
					o.setName("minutes").setDescription("How long to stay offline (15 if unset)").setMinValue(1).setMaxValue(240),
				)
				.addStringOption((o) =>
					o.setName("reason").setDescription("Shown to servers with the warning").setMaxLength(200),
				),
		)
		.addSubcommand((sub) => sub.setName("cancel").setDescription("Cancel the scheduled window"))
		.addSubcommand((sub) => sub.setName("status").setDescription("Show the next window and what is waiting")),
	async execute({ interaction, language }) {
		const account = await getAccountByDiscordId(interaction.user.id).catch(() => null);
		if (!account) {
			return interaction.reply({ content: languageText("restart_not_linked", language), ephemeral: true });
		}
		if (!hasPermission(account, Permission.Operate)) {
			return interaction.reply({ content: languageText("restart_not_admin", language), ephemeral: true });
		}

		const sub = interaction.options.getSubcommand();
		if (sub === "schedule") {
			const start = Date.now() + interaction.options.getInteger("in", true) * 60_000;
			const minutes = interaction.options.getInteger("minutes") ?? 15;
			const reason = interaction.options.getString("reason") ?? undefined;
			scheduleMaintenance({ start: new Date(start).toISOString(), minutes, reason });
			globalApp.important(`Maintenance scheduled by account ${account.id} at ${new Date(start).toISOString()} for ${minutes} min`);
			return interaction.reply({
				content: languageText("maintenance_scheduled", language, {
					start: `<t:${Math.floor(start / 1000)}:R>`,
					minutes,
				}),
				ephemeral: true,
			});
		}
		if (sub === "cancel") {
			const cancelled = cancelMaintenance();
			return interaction.reply({
				content: languageText(cancelled ? "maintenance_cancelled" : "maintenance_none", language),
				ephemeral: true,
			});
		}

		const window = currentWindow();
		const pending = readDeployState()?.pending;
		const lines = [
			window
				? languageText("maintenance_next", language, {
						start: `<t:${Math.floor(window.start / 1000)}:F>`,
						minutes: Math.round((window.end - window.start) / 60_000),
					})
				: languageText("maintenance_none", language),
			pending
				? languageText("maintenance_waiting", language, { version: pending.sha.slice(0, 7), subject: pending.subject })
				: languageText("maintenance_up_to_date", language),
		];
		if (window?.onlyWithUpdate && !hasUpdate()) lines.push(languageText("maintenance_will_skip", language));
		return interaction.reply({ content: lines.join("\n"), ephemeral: true });
	},
} as Command<SlashCommandBuilder>;
