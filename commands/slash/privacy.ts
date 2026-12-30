import {
	ActionRowBuilder,
	AttachmentBuilder,
	ButtonBuilder,
	ButtonStyle,
	ComponentType,
	MessageFlags,
	SlashCommandBuilder,
} from "discord.js";
import { deleteAccount } from "../../lib/deleteAccount";
import { type Command, type Language } from "../../lib/interaction";
import { languageText } from "../../lib/language";
import { exportUserData, FORGET_TARGETS, type ForgetTarget, type Forgotten, forget, privacyReport, setPrivacy } from "../../lib/privacy";
import { isPrivacyOption, PRIVACY_OPTIONS, type PrivacyOption } from "../../lib/privacyPlan";

/** The English names of the choices, as the command offers them. */
const OPTION_NAMES: Record<PrivacyOption, string> = {
	voiceCommands: "Voice commands (I listen for my name when you speak)",
	listenHistory: "Listen history (radio learns your taste)",
	usageHistory: "Usage history (your command stats)",
	wakeClips: "Voice clips (help me hear my name)",
	transcriptLogs: "Voice transcripts in the bot's log",
	voiceMemory: "Follow-ups (remember what you asked, by voice or in chat, for a minute)",
	chatContext: "Chat context (your recent messages when someone tags me)",
};

/** How long the delete-account buttons wait for a press. */
const DELETE_CONFIRM_MS = 60_000;

const FORGET_NAMES: Record<ForgetTarget, string> = {
	listenHistory: "Listen history",
	usageHistory: "Usage history",
	wakeClips: "Voice clips",
	all: "Everything",
};

/** What goes with everything else, a line each. */
const alsoDeleted = ({ modLog, songLinks }: Pick<Forgotten, "modLog" | "songLinks">, language: Language) =>
	(modLog ? `\n${languageText("privacy_forgot_modlog", language, { count: modLog })}` : "") +
	(songLinks ? `\n${languageText("privacy_forgot_songlinks", language, { count: songLinks })}` : "");

const optionLabel = (option: PrivacyOption, language: Language) =>
	languageText(`privacy_option_${option}`, language);

/** The `/privacy show` text: each choice, what it keeps, and how much. */
export function privacyText(userId: string, language: Language) {
	const report = privacyReport(userId);
	const stored: Partial<Record<PrivacyOption, string>> = {
		listenHistory: languageText("privacy_stored_listens", language, { count: report.stored.listens }),
		usageHistory: languageText("privacy_stored_uses", language, { count: report.stored.uses }),
		wakeClips:
			report.clipKeepDays > 0
				? languageText("privacy_stored_clips", language, {
						count: report.stored.clips,
						days: report.clipKeepDays,
					})
				: languageText("privacy_stored_clips_always", language, { count: report.stored.clips }),
	};
	const lines = PRIVACY_OPTIONS.map((option) => {
		// Voice commands are off for someone who has not agreed, whatever they chose.
		const waiting = option === "voiceCommands" && report.available[option] && !report.agreed;
		const mark = report.choices[option] && !waiting ? "✅" : "⬜";
		const unavailable = !report.available[option]
			? ` ${languageText("privacy_unavailable", language)}`
			: waiting
				? ` ${languageText("privacy_not_agreed", language)}`
				: "";
		const kept = stored[option] ? ` · ${stored[option]}` : "";
		return `${mark} **${optionLabel(option, language)}**${unavailable}${kept}\n-# ${languageText(`privacy_desc_${option}`, language)}`;
	});
	const top = report.topCommands.length
		? `\n${languageText("privacy_top_commands", language, {
				list: report.topCommands.map(({ name, count }) => `\`/${name}\` ×${count}`).join(", "),
			})}`
		: "";
	return [
		languageText("privacy_title", language),
		...lines,
		top,
		languageText("privacy_footer", language),
	]
		.filter(Boolean)
		.join("\n");
}

export default {
	data: new SlashCommandBuilder()
		.setName("privacy")
		.setDescription("See and choose what I keep about you, delete it or download it")
		.addSubcommand((sub) =>
			sub.setName("show").setDescription("See what I keep about you and what you have chosen"),
		)
		.addSubcommand((sub) =>
			sub
				.setName("set")
				.setDescription("Turn one kind of data on or off; off also deletes what it kept")
				.addStringOption((opt) =>
					opt
						.setName("option")
						.setDescription("What to turn on or off")
						.setRequired(true)
						.addChoices(...PRIVACY_OPTIONS.map((value) => ({ name: OPTION_NAMES[value], value }))),
				)
				.addBooleanOption((opt) =>
					opt.setName("enabled").setDescription("On to allow it, off to stop and delete it").setRequired(true),
				),
		)
		.addSubcommand((sub) =>
			sub
				.setName("forget")
				.setDescription("Delete what I keep about you, keeping your choices")
				.addStringOption((opt) =>
					opt
						.setName("what")
						.setDescription("What to delete")
						.setRequired(true)
						.addChoices(...FORGET_TARGETS.map((value) => ({ name: FORGET_NAMES[value], value }))),
				),
		)
		.addSubcommand((sub) => sub.setName("export").setDescription("Download everything I keep about you"))
		.addSubcommand((sub) =>
			sub
				.setName("delete-account")
				.setDescription("Delete your Amhra account: everything I keep, your settings and your dashboard account"),
		),
	async execute({ interaction, language }) {
		// Anyone's own choice, about their own data, wherever they are.
		const userId = interaction.user.id;
		const sub = interaction.options.getSubcommand(true);
		if (sub === "show") {
			await interaction.reply({ content: privacyText(userId, language), flags: MessageFlags.Ephemeral });
			return;
		}
		if (sub === "set") {
			const option = interaction.options.getString("option", true);
			if (!isPrivacyOption(option)) return;
			const enabled = interaction.options.getBoolean("enabled", true);
			const { deleted } = setPrivacy(userId, { [option]: enabled });
			const count = deleted.listens + deleted.uses + deleted.clips;
			const key = enabled ? "privacy_set_on" : count ? "privacy_set_off_deleted" : "privacy_set_off";
			await interaction.reply({
				content: languageText(key, language, { option: optionLabel(option, language), count }),
				flags: MessageFlags.Ephemeral,
			});
			return;
		}
		if (sub === "forget") {
			const what = interaction.options.getString("what", true) as ForgetTarget;
			if (!FORGET_TARGETS.includes(what)) return;
			const deleted = forget(userId, what);
			await interaction.reply({
				content: languageText("privacy_forgot", language, { ...deleted }) + alsoDeleted(deleted, language),
				flags: MessageFlags.Ephemeral,
			});
			return;
		}
		if (sub === "delete-account") {
			const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
				new ButtonBuilder()
					.setCustomId("privacy-delete-yes")
					.setLabel(languageText("privacy_delete_confirm", language))
					.setStyle(ButtonStyle.Danger),
				new ButtonBuilder()
					.setCustomId("privacy-delete-no")
					.setLabel(languageText("privacy_delete_cancel", language))
					.setStyle(ButtonStyle.Secondary),
			);
			const reply = await interaction.reply({
				content: languageText("privacy_delete_ask", language),
				components: [row],
				flags: MessageFlags.Ephemeral,
				withResponse: true,
			});
			const press = await reply.resource?.message
				?.awaitMessageComponent({
					componentType: ComponentType.Button,
					time: DELETE_CONFIRM_MS,
					filter: (button) => button.user.id === userId,
				})
				.catch(() => null);
			if (!press || press.customId !== "privacy-delete-yes") {
				await interaction
					.editReply({ content: languageText("privacy_delete_kept", language), components: [] })
					.catch(() => {});
				if (press) await press.deferUpdate().catch(() => {});
				return;
			}
			await press.deferUpdate().catch(() => {});
			const deleted = await deleteAccount(userId);
			await interaction
				.editReply({
					content: deleted.lastAdmin
						? languageText("privacy_delete_last_admin", language)
						: languageText(
								deleted.dashboardAccount === "failed"
									? "privacy_deleted_account_failed"
									: deleted.dashboardAccount
										? "privacy_deleted_account_dashboard"
										: "privacy_deleted_account",
								language,
								{ listens: deleted.listens, uses: deleted.uses, clips: deleted.clips },
							) + alsoDeleted(deleted, language),
					components: [],
				})
				.catch(() => {});
			return;
		}
		if (sub === "export") {
			const file = new AttachmentBuilder(Buffer.from(JSON.stringify(exportUserData(userId), null, 2)), {
				name: `amhra-data-${userId}.json`,
			});
			await interaction.reply({
				content: languageText("privacy_export", language),
				files: [file],
				flags: MessageFlags.Ephemeral,
			});
		}
	},
} as Command<SlashCommandBuilder>;
