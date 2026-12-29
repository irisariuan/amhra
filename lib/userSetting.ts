import { settingStore } from "./settingStore";
import type { PrivacyChoices } from "./privacyPlan";
import type { Language } from "./interaction";
import type { LyricsChoice } from "./lyricsChoice";
import type { VoiceLanguage } from "./voice/voiceSetting";

/** What each user has chosen for themselves, in every guild. */
export interface UserSetting {
	/**
	 * Post what the bot heard after this user said its name, every time:
	 * "listening…" at once, then the words. Their own choice, since it puts
	 * what they said in the channel.
	 */
	showTranscript?: boolean;
	/**
	 * Hear the bot say what it does for this user's voice commands, where the
	 * bot speaks at all. On unless they turn it off.
	 */
	spokenAnswers?: boolean;
	/**
	 * The languages this user speaks, the likeliest first, Mandarin and Cantonese
	 * apart. The model goes by them to decide what to have them heard in again;
	 * only one, and the recogniser just hears them in it.
	 */
	voiceLanguages?: VoiceLanguage[];
	/**
	 * The language to answer this user in, whichever they spoke. Unset, in the
	 * one heard. Mandarin and Cantonese are separate: each has its own voice.
	 */
	voiceOutputLanguage?: VoiceLanguage;
	/**
	 * What this user lets the bot keep about them, from `/privacy` or the
	 * dashboard. Unset choices take the defaults in lib/privacyPlan.ts.
	 */
	privacy?: Partial<PrivacyChoices>;
	/**
	 * The language of the bot's replies to their slash commands, whatever
	 * their Discord language is. Unset, their Discord language; a server whose
	 * admin locked its language still answers in that.
	 */
	language?: Language;
	/** Where they last picked a song's lyrics from, tried first for every song (lib/lyricsChoice.ts). */
	lyricsChoice?: LyricsChoice;
	/**
	 * How a session they start begins: radio, loop and skipping non-music
	 * on or off. Unset, as the server starts it. A lock on the server wins.
	 * Set from the dashboard's Settings tab (lib/personalSettings.ts).
	 */
	startRadio?: boolean;
	startLoop?: boolean;
	startAutoSkip?: boolean;
	/**
	 * When they agreed to the Terms of Service and the Privacy Policy, in ms:
	 * their first command, or the button under the voice channel's notice.
	 * Unset, they are not an Amhra user yet (lib/agreement.ts).
	 */
	agreedAt?: number;
	/**
	 * When the bot told them that it also reads their next chat messages for
	 * a minute after answering them, in ms. Until then it does not
	 * (lib/mention/followUps.ts).
	 */
	followUpsToldAt?: number;
	/** Their old per-account Settings row was copied in (lib/personalSettings.ts `fromAccountSetting`). */
	importedAccountSetting?: boolean;
}

const store = settingStore<UserSetting>(`${process.cwd()}/data/userSetting.json`);

export const userSetting = store.get;
export const setUserSetting = store.set;
export const allUserSettings = store.all;
export const replaceUserSetting = store.replace;
/** Point the store at another file, for tests. */
export const useUserSettingFile = store.use;

/** Remember where they picked their lyrics from, or with null forget it. */
export function rememberLyrics(userId: string, choice: LyricsChoice | null) {
	const { lyricsChoice: _old, ...rest } = userSetting(userId);
	replaceUserSetting(userId, choice ? { ...rest, lyricsChoice: choice } : rest);
}
