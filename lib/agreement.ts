import { readSetting } from "./setting";
import { allUserSettings, setUserSetting, type UserSetting, userSetting } from "./userSetting";
import { resolveChoices } from "./privacyPlan";

/**
 * Who is an Amhra user: someone who agreed to the Terms of Service and the
 * Privacy Policy, by using one of the bot's commands or by pressing the
 * button under the voice channel's notice. The first time, they are told so
 * (`TERMS_AGREED_NOTICE`). The bot listens to voice commands only from them,
 * and only while their `voiceCommands` privacy choice is on.
 *
 * Using a command before this existed does not count: they agree, and are
 * told, the next time they use one.
 */

/** Whether they agreed to the terms. */
export function isAmhraUser(userId: string) {
	return agreedIn(userSetting(userId));
}

function agreedIn(setting: UserSetting | undefined) {
	return typeof setting?.agreedAt === "number";
}

/** Whether the bot may hear their voice commands: they agreed, and did not turn them off. */
export function hearsVoiceIn(setting: UserSetting | undefined) {
	return agreedIn(setting) && resolveChoices(setting?.privacy).voiceCommands;
}

/** Everyone whose voice commands the bot may hear. */
export function voiceUsers() {
	return Object.entries(allUserSettings())
		.filter(([, setting]) => hearsVoiceIn(setting))
		.map(([userId]) => userId);
}

/** Whether the bot may hear this person's voice commands. */
export function hearsVoice(userId: string) {
	return hearsVoiceIn(userSetting(userId));
}

/** Told when who the bot may hear changes: the voice side tells the sidecars. */
let onChange: (() => void) | null = null;

export function onVoiceUsersChange(listener: () => void) {
	onChange = listener;
}

/** Tell the voice side that who it may hear changed. */
export function voiceUsersChanged() {
	onChange?.();
}

/**
 * Record that they agreed. True only the first time, when they should be told
 * they are now an Amhra user.
 */
export function agree(userId: string, now = Date.now()) {
	if (isAmhraUser(userId)) return false;
	setUserSetting(userId, { agreedAt: now });
	voiceUsersChanged();
	return true;
}

/** Where the dashboard's Terms and Privacy Policy are, when the bot knows its address. */
export function legalLinks(setting = readSetting()) {
	if (!setting.WEBSITE) return null;
	const base = `${setting.HTTPS ? "https" : "http"}://${setting.WEBSITE}`;
	return { terms: `${base}/terms`, privacy: `${base}/privacy` };
}
