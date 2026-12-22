import {
	ActionRowBuilder,
	ButtonBuilder,
	type ButtonInteraction,
	ButtonStyle,
	MessageFlags,
} from "discord.js";
import { agree, hearsVoice, isAmhraUser, legalLinks, voiceUsersChanged } from "./agreement";
import type { Language } from "./interaction";
import { languageText } from "./language";
import { privacyChoices } from "./privacyChoices";
import { setUserSetting, userSetting } from "./userSetting";
import { logger } from "./log/logger";

const log = logger("commands");

/**
 * Agreeing to the terms, in Discord: the Agree button shown instead of
 * someone's first command, and the button under the voice channel's notice.
 * lib/agreement.ts keeps the record.
 */

/** The custom id of the button under the voice channel's notice. */
export const VOICE_AGREE_ID = "amhra:voiceAgree";

/** `{terms}` and `{privacy}`, as links where the bot knows the dashboard's address. */
export function legalNames(language: Language): Record<"terms" | "privacy", string> {
	const terms = languageText("terms_name", language);
	const privacy = languageText("privacy_policy_name", language);
	const links = legalLinks();
	if (!links) return { terms, privacy };
	return { terms: `[${terms}](<${links.terms}>)`, privacy: `[${privacy}](<${links.privacy}>)` };
}

/** The button that turns voice commands on for whoever presses it. */
export function voiceAgreeRow(language: Language) {
	return new ActionRowBuilder<ButtonBuilder>().addComponents(
		new ButtonBuilder()
			.setCustomId(VOICE_AGREE_ID)
			.setLabel(languageText("voice_agree_button", language))
			.setEmoji("🎙️")
			.setStyle(ButtonStyle.Primary),
	);
}

/**
 * They pressed the button: they agree to the terms, and want voice commands,
 * so a `voiceCommands` choice they turned off is turned back on.
 */
export async function onVoiceAgree(interaction: ButtonInteraction, language: Language) {
	const userId = interaction.user.id;
	const already = hearsVoice(userId);
	if (!already) {
		const newlyAgreed = agree(userId);
		if (!privacyChoices(userId).voiceCommands) {
			const { privacy } = userSetting(userId);
			setUserSetting(userId, { privacy: { ...privacy, voiceCommands: true } });
			voiceUsersChanged();
		}
		if (newlyAgreed) log.info(`${interaction.user.username} agreed to the terms (voice button)`);
	}
	await interaction
		.reply({
			content: languageText(already ? "voice_already_on" : "voice_agreed_reply", language),
			flags: MessageFlags.Ephemeral,
		})
		.catch(() => {});
}

/** The custom id of the Agree button shown before someone's first command. */
export const TERMS_AGREE_ID = "amhra:agree";

/** Commands anyone may use without agreeing: seeing and deleting their own data. */
const OPEN_COMMANDS = new Set(["privacy"]);

/** Whether this command must wait until they agree to the terms. */
export function needsAgreement(userId: string, commandName: string) {
	return !OPEN_COMMANDS.has(commandName) && !isAmhraUser(userId);
}

/**
 * What someone who has not agreed sees instead of their command: the Terms
 * and Privacy Policy, and an Agree button. The command does not run.
 */
export function termsGate(language: Language) {
	return {
		content: languageText("terms_gate", language, legalNames(language)),
		components: [
			new ActionRowBuilder<ButtonBuilder>().addComponents(
				new ButtonBuilder()
					.setCustomId(TERMS_AGREE_ID)
					.setLabel(languageText("agree_button", language))
					.setStyle(ButtonStyle.Success),
			),
		],
	};
}

/** They pressed Agree: they are an Amhra user from now on, and run their command again. */
export async function onTermsAgree(interaction: ButtonInteraction, language: Language) {
	const newlyAgreed = agree(interaction.user.id);
	if (newlyAgreed) log.info(`${interaction.user.username} agreed to the terms`);
	const content = languageText(newlyAgreed ? "terms_agreed_reply" : "terms_already_agreed", language);
	await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
}
