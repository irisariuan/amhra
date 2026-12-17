import { Language } from "./interaction";
import type { UserSetting } from "./userSetting";
import { VOICE_LANGUAGES, type VoiceLanguage } from "./voice/voiceSetting";

/**
 * The choices each person makes for themselves, in Discord or on the
 * dashboard's Settings tab. One store, data/userSetting.json keyed by Discord
 * user id (lib/userSetting.ts), so a change made in one place shows in the
 * other. Pure, so it is tested without files.
 *
 * A choice nobody made is absent, and the bot uses the default: the
 * dashboard shows it with the gray "Default" tick, as on the admin settings.
 */

export const PERSONAL_KEYS = [
	"startRadio",
	"startLoop",
	"startAutoSkip",
	"language",
	"showTranscript",
	"spokenAnswers",
	"voiceLanguages",
	"voiceOutputLanguage",
] as const;
export type PersonalKey = (typeof PERSONAL_KEYS)[number];
export type PersonalValues = Pick<UserSetting, PersonalKey>;

/**
 * What each choice is when it was never made. `null` means "nothing of its
 * own": the start choices follow each server's, the language follows their
 * Discord language, and voice answers come in the language they spoke.
 */
export const PERSONAL_DEFAULTS: { [K in PersonalKey]-?: NonNullable<UserSetting[K]> | null } = {
	startRadio: null,
	startLoop: null,
	startAutoSkip: null,
	language: null,
	showTranscript: false,
	spokenAnswers: true,
	voiceLanguages: [],
	voiceOutputLanguage: null,
};

/** The bot's own texts come in these. */
export const PERSONAL_LANGUAGES = [Language.English, Language.TraditionalChinese, Language.Japanese, Language.Korean];

function isVoiceLanguage(value: unknown): value is VoiceLanguage {
	return typeof value === "string" && value in VOICE_LANGUAGES;
}

/** What someone has chosen, and only that: junk in the file is left out. */
export function chosenValues(setting: Partial<UserSetting>): PersonalValues {
	const out: PersonalValues = {};
	for (const key of ["startRadio", "startLoop", "startAutoSkip", "showTranscript", "spokenAnswers"] as const) {
		if (typeof setting[key] === "boolean") out[key] = setting[key];
	}
	if (PERSONAL_LANGUAGES.includes(setting.language as Language)) out.language = setting.language;
	if (Array.isArray(setting.voiceLanguages)) {
		out.voiceLanguages = [...new Set(setting.voiceLanguages.filter(isVoiceLanguage))];
	}
	if (isVoiceLanguage(setting.voiceOutputLanguage)) out.voiceOutputLanguage = setting.voiceOutputLanguage;
	return out;
}

/** For the dashboard: each value in effect, which were chosen, and the defaults. */
export function personalReport(setting: Partial<UserSetting>) {
	const chosen = chosenValues(setting);
	const values = { ...PERSONAL_DEFAULTS, ...chosen };
	return {
		values,
		chosen: PERSONAL_KEYS.filter((key) => key in chosen),
		defaults: PERSONAL_DEFAULTS,
	};
}

export type PersonalPatch = { [K in PersonalKey]?: UserSetting[K] | null } & { $unset?: PersonalKey[] };

/**
 * Their setting after a change from the dashboard: each key given is chosen,
 * and each in `$unset` (or given as null) goes back to the default. Other
 * things kept for them (privacy) are left alone.
 */
export function applyPersonalPatch(setting: Partial<UserSetting>, patch: PersonalPatch): Partial<UserSetting> {
	const next: Partial<UserSetting> = { ...setting };
	const record = next as Record<string, unknown>;
	for (const key of PERSONAL_KEYS) {
		if (!(key in patch)) continue;
		const value = patch[key];
		if (value === null || value === undefined) delete record[key];
		else record[key] = value;
	}
	for (const key of patch.$unset ?? []) delete record[key];
	// Keep only well-formed choices; anything else falls back to the default.
	const clean = chosenValues(next);
	for (const key of PERSONAL_KEYS) {
		if (key in clean) record[key] = clean[key];
		else delete record[key];
	}
	return next;
}

/**
 * Settings saved per web account before they moved here (the Settings tab's
 * old table). Each was stored with a default, so only what differs from it
 * can be told apart as a choice: those are kept, the rest become "Default".
 */
export function fromAccountSetting(row: {
	autoSkipNonMusic: boolean;
	loop: boolean;
	autoSuggest: boolean;
	language: string;
}): PersonalValues {
	const out: PersonalValues = {};
	if (row.autoSuggest) out.startRadio = true;
	if (row.loop) out.startLoop = true;
	if (row.autoSkipNonMusic) out.startAutoSkip = true;
	if (row.language !== Language.English && PERSONAL_LANGUAGES.includes(row.language as Language)) {
		out.language = row.language as Language;
	}
	return out;
}

/**
 * What a session they start begins with, on top of the server's own starting
 * choices: a choice of theirs wins, unless a web admin locked the server's.
 * Undefined leaves the server's in place.
 */
export function personalStart(
	setting: Partial<UserSetting>,
	locked: (key: "radio" | "loop" | "autoSkip") => boolean,
	{ helper }: { helper: boolean },
): { radio?: boolean; loop?: boolean; autoSkip?: boolean } {
	const chosen = chosenValues(setting);
	const out: { radio?: boolean; loop?: boolean; autoSkip?: boolean } = {};
	// Radio stays with the main bot
	if (chosen.startRadio !== undefined && !helper && !locked("radio")) out.radio = chosen.startRadio;
	if (chosen.startLoop !== undefined && !locked("loop")) out.loop = chosen.startLoop;
	if (chosen.startAutoSkip !== undefined && !locked("autoSkip")) out.autoSkip = chosen.startAutoSkip;
	return out;
}
