import {
	ActionRowBuilder,
	ButtonBuilder,
	type ButtonInteraction,
	ButtonStyle,
	MessageFlags,
	type RepliableInteraction,
} from "discord.js";
import { agree, hearsVoice, legalLinks, voiceUsersChanged } from "./agreement";
import type { Language } from "./interaction";
import { languageText } from "./language";
import { privacyChoices } from "./privacyChoices";
import { setUserSetting, userSetting } from "./userSetting";
import { globalApp } from "./misc";

/**
 * What people are told about agreeing to the terms, in Discord: the button
 * under the voice channel's notice, and the one-time "you are now an Amhra
 * user" message after their first command. lib/agreement.ts keeps the record.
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
		if (newlyAgreed) globalApp.important(`${interaction.user.username} agreed to the terms (voice button)`);
	}
	await interaction
		.reply({
			content: languageText(already ? "voice_already_on" : "voice_agreed_reply", language),
			flags: MessageFlags.Ephemeral,
		})
		.catch(() => {});
}

/**
 * Their first command: record that they agreed, and the one-time notice to
 * send them, or null when they had already agreed.
 */
export function welcomeIfNew(userId: string, language: Language): string | null {
	if (!agree(userId)) return null;
	return languageText("terms_agreed_notice", language, legalNames(language));
}

/** Their first command was this interaction: tell them, only them. */
export async function welcomeAfter(interaction: RepliableInteraction, language: Language) {
	const notice = welcomeIfNew(interaction.user.id, language);
	if (!notice) return;
	const payload = { content: notice, flags: MessageFlags.Ephemeral } as const;
	const sent = interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload);
	await sent.catch(() => {});
}
