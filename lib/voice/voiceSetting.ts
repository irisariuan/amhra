import { serverValue } from "../serverSetting";
import { readSetting, type Setting } from "../setting";
import { modelEndpoint } from "./intentServer";

/**
 * Who may be heard, decided from the settings alone. Kept apart from the code
 * that acts on what is heard so the sidecar client can ask without importing
 * the player.
 */

/** How far the music drops while someone is giving a command. */
export const DEFAULT_DUCK_VOLUME = 0.3;

/** Where the sidecar puts the wake clips, relative to where it starts. */
export const WAKE_CLIPS_DIR = "data/recordings/wake-clips";

/**
 * The languages someone can ask to be heard in, as the recogniser and the speech
 * models name them, and as they are offered.
 */
export const VOICE_LANGUAGES = {
	en: "English",
	zh: "Chinese (Mandarin) 普通話",
	yue: "Chinese (Cantonese) 廣東話",
	ja: "Japanese 日本語",
	ko: "Korean 한국어",
} as const;
export type VoiceLanguage = keyof typeof VOICE_LANGUAGES;

/**
 * The recogniser can be told the language for each window, which is what hearing
 * a command again and a member's own language take. Qwen3-ASR and Gemma can:
 * the others fix theirs when they are loaded.
 */
export function recogniserTakesLanguage(setting: Setting = readSetting()) {
	const recogniser = voiceRecogniser(setting);
	return recogniser.startsWith("qwen3-") || recogniser.startsWith("gemma-");
}

/**
 * The recogniser the setting names. One saved as "qwen3", from when Qwen3-ASR
 * came in one size, is the 0.6B that was.
 */
export function voiceRecogniser(setting: Setting = readSetting()): NonNullable<Setting["VOICE_RECOGNISER"]> {
	const saved: string | undefined = setting.VOICE_RECOGNISER;
	if (saved === undefined || saved === "qwen3") return "qwen3-0.6B";
	return saved as NonNullable<Setting["VOICE_RECOGNISER"]>;
}

/**
 * The language to tell the recogniser to hear someone in: only when they speak
 * just the one. With more it has to guess, as told one it can translate what is
 * said in another rather than write it down.
 */
export function pinnedLanguage(speaks: VoiceLanguage[] = []) {
	return speaks.length === 1 ? (speaks[0] ?? null) : null;
}

/**
 * What the recogniser reported, in terms of what they speak. Guessing, it tells
 * Mandarin from Cantonese by a few written characters, so "暫停" reads as Mandarin
 * from someone who put Cantonese first.
 */
export function heardAs(lang: string | null, speaks: VoiceLanguage[] = []) {
	if (lang !== "zh" && lang !== "yue") return lang;
	return speaks.find((language) => language === "zh" || language === "yue") ?? lang;
}

/**
 * Whether what was reported is something they speak. If not it may well be a
 * wrong guess, for the model to look at. They may have said nothing about it.
 */
export function speaksIt(lang: string | null, speaks: VoiceLanguage[] = []) {
	return !speaks.length || lang === null || speaks.some((language) => language === lang);
}

/** The bot's owner allows voice commands at all. */
export function voiceCommandsAllowed(setting: Setting = readSetting()) {
	return setting.VOICE_COMMANDS === true;
}

/** Wake clips are kept. On unless switched off, and only where voice commands are. */
export function collectsWakeClips(setting: Setting = readSetting()) {
	return voiceCommandsAllowed(setting) && setting.VOICE_COLLECT_WAKE_CLIPS !== false;
}

/** The bot says aloud what it does for a voice command. Off unless set. */
export function speaksAnswers(setting: Setting = readSetting()) {
	return voiceCommandsAllowed(setting) && setting.VOICE_SPEECH === true;
}

/** The guild has opted in, and the bot allows it. */
export function guildListens(guildId: string, setting: Setting = readSetting()) {
	return voiceCommandsAllowed(setting) && serverValue(guildId, "voiceCommands", setting) === true;
}

/**
 * The sidecar's flags for voice commands, or none when they are not allowed.
 *
 * Starting with them costs every guild the models' memory, but hears nothing
 * by itself: each guild's audio is dropped undecrypted until its own
 * `connect` or `setListen` says it opted in.
 */
export function voiceCommandArgs(setting: Setting = readSetting()): string[] {
	if (!voiceCommandsAllowed(setting)) return [];
	const args = ["--voice-commands"];
	if (setting.VOICE_WAKE_CLASSIFIER) {
		args.push("--wake-classifier", setting.VOICE_WAKE_CLASSIFIER);
	} else {
		args.push(
			"--wake-model",
			setting.VOICE_WAKE_MODEL ?? "models/voice/kws-emhara",
			"--wake-keywords",
			setting.VOICE_WAKE_KEYWORDS ?? "training/wake/keywords.txt",
		);
	}
	if (collectsWakeClips(setting)) args.push("--wake-clips", WAKE_CLIPS_DIR);
	if (setting.VOICE_WAKE_CHIME !== false) args.push("--wake-chime");
	const duck = setting.VOICE_DUCK_VOLUME ?? DEFAULT_DUCK_VOLUME;
	if (duck < 1) args.push("--wake-duck", String(Math.max(0, duck)));
	if (setting.VOICE_RECOGNISER) {
		args.push("--recogniser", voiceRecogniser(setting));
	}
	// A Gemma is not the sidecar's to load: it asks the model's server.
	const endpoint = modelEndpoint(setting);
	if (endpoint?.audio) {
		args.push("--recogniser-url", endpoint.url, "--recogniser-model", endpoint.model);
		// Its server can be loading, or it can write another language down.
		const fallback = setting.VOICE_RECOGNISER_FALLBACK ?? "sensevoice";
		if (fallback !== "none") args.push("--recogniser-fallback", fallback);
	}
	if (setting.VOICE_RECOGNISER_PROVIDER) {
		args.push("--recogniser-provider", setting.VOICE_RECOGNISER_PROVIDER);
	}
	if (setting.VOICE_WAKE_PROVIDER) {
		args.push("--wake-provider", setting.VOICE_WAKE_PROVIDER);
	}
	if (setting.VOICE_LANGUAGE && setting.VOICE_LANGUAGE !== "auto") {
		args.push("--recogniser-language", setting.VOICE_LANGUAGE);
	}
	const threads = setting.VOICE_RECOGNISER_THREADS;
	if (threads !== undefined && Number.isInteger(threads) && threads >= 1) {
		args.push("--recogniser-threads", String(threads));
	}
	const idle = setting.VOICE_RECOGNISER_IDLE_MINUTES;
	if (idle !== undefined && Number.isInteger(idle) && idle >= 0) {
		args.push("--recogniser-idle-minutes", String(idle));
	}
	if (speaksAnswers(setting)) {
		args.push("--speech");
		const threads = setting.VOICE_SPEECH_THREADS;
		if (threads !== undefined && Number.isInteger(threads) && threads >= 1) {
			args.push("--speech-threads", String(threads));
		}
		if (setting.VOICE_SPEECH_PROVIDER) {
			args.push("--speech-provider", setting.VOICE_SPEECH_PROVIDER);
		}
	}
	const { waitForSpeechMs, endSilenceMs, maxCaptureMs } = voiceTimings(setting);
	const timings = [
		["--wait-for-speech-ms", waitForSpeechMs],
		["--end-silence-ms", endSilenceMs],
		["--max-capture-ms", maxCaptureMs],
	] as const;
	for (const [flag, ms] of timings) {
		if (ms !== null) args.push(flag, String(ms));
	}
	return args;
}

/**
 * How long voice commands wait, in ms, as the sidecar's `setTimings` takes
 * them: after the name for a command, the silence that ends one, and the
 * longest one. Null where unset, for the sidecar's default.
 */
export function voiceTimings(setting: Setting = readSetting()) {
	const ms = (value: number | undefined) =>
		value !== undefined && Number.isInteger(value) && value > 0 ? value : null;
	return {
		waitForSpeechMs: ms(setting.VOICE_WAIT_FOR_COMMAND_MS),
		endSilenceMs: ms(setting.VOICE_END_SILENCE_MS),
		maxCaptureMs: ms(setting.VOICE_MAX_COMMAND_MS),
	};
}
