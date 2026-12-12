import { type PrivacyChoices, type PrivacyOption, resolveChoices } from "./privacyPlan";
import { allUserSettings, userSetting } from "./userSetting";

/**
 * Reading what each person lets the bot keep. Apart from lib/privacy.ts, which
 * also deletes, so the stores that ask (listen history, usage history) need
 * not import what deletes from them.
 */

/** Their choices, with the defaults for what they never chose. */
export function privacyChoices(userId: string): PrivacyChoices {
	return resolveChoices(userSetting(userId).privacy);
}

/** Whether this person lets the bot keep this about them. */
export function allows(userId: string, option: PrivacyOption) {
	return privacyChoices(userId)[option];
}

/** Everyone who turned this on, for choices whose default is off. */
export function everyoneAllowing(option: PrivacyOption) {
	return Object.entries(allUserSettings())
		.filter(([, setting]) => resolveChoices(setting.privacy)[option])
		.map(([userId]) => userId);
}
