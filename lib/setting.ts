import { writeFileSync, readFileSync } from "node:fs";
import { reloadLanguages } from "./language";
import type { MaintenanceDay } from "./maintenancePlan";

let setting: Setting | null = null;

export function readSetting(
	file = `${process.cwd()}/data/setting.json`,
): Setting {
	if (setting === null) {
		setting = upToDate(JSON.parse(readFileSync(file, "utf8")));
	}
	return setting ?? upToDate(JSON.parse(readFileSync(file, "utf8")));
}

/** Settings nothing reads any more, which an older setting.json may still hold. */
const REMOVED_KEYS = ["PREFIX", "PRELOAD", "MESSAGE_LOGGING", "VOICE_LOGGING", "SEEK"];

/** Settings the bot cannot do without: an emptied one stays, to be seen and mended. */
const REQUIRED_KEYS = new Set(["CLIENT_ID", "REDIRECT_URI"]);

/**
 * A saved setting.json as this version means it. Settings since removed are
 * left out, so the next save takes them out of the file too. Values under an
 * old name get the new one: "qwen3" was Qwen3-ASR 0.6B, when that was its
 * only size.
 *
 * An emptied text means its default, and a cache limit of 0 no limit, as both
 * do when unset: taken as they stand, they would name a program "" and leave
 * no room for any song.
 */
export function upToDate<T extends Partial<Setting>>(saved: T): T {
	const values = saved as Record<string, unknown>;
	for (const key of REMOVED_KEYS) delete values[key];
	for (const key of Object.keys(values)) {
		if (values[key] === "" && !REQUIRED_KEYS.has(key)) delete values[key];
	}
	if (typeof values.MAX_CACHE_IN_GB === "number" && !(values.MAX_CACHE_IN_GB > 0)) delete values.MAX_CACHE_IN_GB;
	if ((saved.VOICE_RECOGNISER as string | undefined) === "qwen3") {
		saved.VOICE_RECOGNISER = "qwen3-0.6B";
	}
	return saved;
}

/**
 * Use these settings rather than data/setting.json, which the setup tool
 * writes and git ignores. For tests on a checkout without one.
 */
export function provideSetting(next: Setting) {
	setting = next;
}

export function reloadSetting(
	reloadLanguage = true,
	file = `${process.cwd()}/data/setting.json`,
) {
	const nextSetting = upToDate(JSON.parse(readFileSync(file, "utf8")) as Setting);
	// Modules commonly retain the object returned by readSetting(). Update that
	// object instead of replacing it so a runtime reload reaches those modules.
	// Keys gone from the file are deleted too: a setting returned to its
	// default from the dashboard must stop applying, not linger until restart.
	if (setting) {
		for (const key of Object.keys(setting)) {
			if (!(key in nextSetting)) delete (setting as unknown as Record<string, unknown>)[key];
		}
		Object.assign(setting, nextSetting);
	} else setting = nextSetting;
	if (reloadLanguage) reloadLanguages();
	return setting;
}

export function writeJsonSync(file: string, data: object) {
	return writeFileSync(file, JSON.stringify(data, null, 4));
}


/**
 * Everything the bot is configured with, except credentials.
 *
 * Tokens live in `.env` and are read through `lib/secrets.ts`: this file is
 * edited from the dashboard, served to it as a schema, and written by the setup
 * tools, so it is the wrong place for anything bearer-shaped.
 */
export interface Setting {
	CLIENT_ID: string;
	TEST_CLIENT_ID: string;

	/** Log lines kept in memory for the dashboard; 0 or less means DEFAULT_LOG_SIZE */
	QUEUE_SIZE: number;
	HTTPS: boolean;
	PORT: number;
	RATE_LIMIT: number;
	REDIRECT_URI: string;
	WEBSITE?: null | string;

	/** Also log `debug` lines (lib/log/entry.ts) */
	DETAIL_LOGGING: boolean;
	USE_YOUTUBE_DL: boolean;
	/** Download through the Rust fetcher instead of yt-dlp */
	USE_NATIVE_FETCH?: boolean;
	/** Override the amhra-fetch binary path; defaults to the cargo build output */
	NATIVE_FETCH_BIN?: string;
	/**
	 * When the Rust fetcher is refused, play the song in a signed-out browser
	 * and keep the audio its player loads (lib/voice/browserFetch.ts).
	 */
	USE_BROWSER_FETCH?: boolean;
	/** Chrome or Chromium for USE_BROWSER_FETCH; found by itself when unset */
	BROWSER_BIN?: string;
	/** Play through the Rust voice sidecar instead of @discordjs/voice */
	USE_RUST_VOICE?: boolean;
	/**
	 * With USE_RUST_VOICE, have the sidecar stream each track straight from
	 * YouTube into the voice connection instead of downloading it into the
	 * cache first. Nothing is written to disk; a track is held in memory while
	 * it plays, so it can still seek both ways, and freed when it ends.
	 */
	NATIVE_NO_CACHE?: boolean;
	/**
	 * Play a track without caching it when its file is larger than this many
	 * MB: it streams straight into voice and nothing is written to disk. A
	 * track already in the cache still plays from there. 0 or unset is off.
	 */
	DIRECT_STREAM_OVER_MB?: number;
	/**
	 * Bring every song to about the same loudness. Off unless set. Only the
	 * Rust voice path can; the legacy path ignores it.
	 */
	NORMALIZE_VOLUME?: boolean;
	/**
	 * Overlap between one track and the next, in milliseconds. Zero is a hard
	 * cut. Only the Rust voice path can blend; the legacy path ignores it.
	 */
	CROSSFADE_IN_MS?: number;
	/**
	 * Overlap when a listener skips, in milliseconds. Kept separate from
	 * CROSSFADE_IN_MS because a skip should feel immediate rather than mixed.
	 */
	SKIP_FADE_IN_MS?: number;
	/** Override the amhra-sidecar binary path; defaults to the cargo build output */
	NATIVE_VOICE_BIN?: string;
	/**
	 * Time in ms the bot may sit idle once no users are left in its voice
	 * channel (bots don't count). Negative disables it.
	 */
	AUTO_LEAVE: number;
	/**
	 * Time in ms the bot may sit in a voice channel with nobody else in it,
	 * playing or not. Negative disables it. Defaults to a minute.
	 */
	AUTO_LEAVE_ALONE?: number;
	/**
	 * Restart into a new release on its own once no server is playing or
	 * listening (lib/autoUpgrade.ts). Only under the deploy supervisor. On
	 * unless set to false.
	 */
	AUTO_UPGRADE?: boolean;
	/**
	 * Move the Rust voice binary to a new build one server at a time, when
	 * only Rust changed (lib/nativeUpgrade.ts). On unless set to false.
	 */
	VOICE_UPGRADE_PER_SERVER?: boolean;
	/**
	 * A repeating maintenance window: the bot goes offline at this local time,
	 * "HH:MM", to put in whatever is staged, after telling servers in use
	 * (lib/maintenance.ts). Unset for none. One-off windows are scheduled
	 * from the dashboard's Overview.
	 */
	MAINTENANCE_TIME?: string;
	/** IANA time zone of MAINTENANCE_TIME, such as "Asia/Hong_Kong". UTC if unset. */
	MAINTENANCE_TIMEZONE?: string;
	/** Days it runs on; every day if unset or empty. */
	MAINTENANCE_DAYS?: MaintenanceDay[];
	/** How long the bot stays offline. 15 if unset. */
	MAINTENANCE_MINUTES?: number;
	/** How long before it servers are told. 10 if unset. */
	MAINTENANCE_ANNOUNCE_MINUTES?: number;
	/** Skip the window when nothing new is staged. On unless false. */
	MAINTENANCE_ONLY_WITH_UPDATE?: boolean;
	USE_COOKIES: boolean;
	/** The most the song cache may take on disk; no limit if unset */
	MAX_CACHE_IN_GB?: number;
	/** Seconds of already-played audio kept in memory for instant backward seek */
	MAX_REPLAY_BUFFER_IN_SEC?: number;
	/** Memory budget for not-yet-played audio; past it the cache file is re-read */
	MAX_STREAM_BUFFER_IN_MB?: number;

	VOLUME_MODIFIER: number;
	/**
	 * Replaced by song bans and blocked members. Read once at start, to move
	 * what it still holds to them (lib/bannedIds.ts).
	 */
	BANNED_IDS?: string[];
	/**
	 * Schedule an upcoming premiere to cut in when it starts, instead of
	 * refusing it, when one is played. Defaults to on.
	 */
	AUTO_SCHEDULE_PREMIERES?: boolean;
	/**
	 * Shift applied to every synced lyric line, in milliseconds. Positive shows
	 * lines later, negative sooner. Defaults to zero.
	 */
	LYRICS_DELAY_MS?: number;

	/**
	 * Let guilds turn on voice commands. Off by default: it needs the Rust
	 * sidecar built with voice commands, and its models hold about 570MB.
	 * Each guild still opts in from the dashboard's Server settings. Read when the sidecar
	 * starts.
	 */
	VOICE_COMMANDS?: boolean;
	/**
	 * Read messages that mention the bot as commands in plain words ("@Amhra
	 * play some lofi"), with the model at VOICE_INTENT_MODEL_URL when it is
	 * set. On unless set to false. Read at start.
	 */
	MENTION_COMMANDS?: boolean;
	/**
	 * With a mention, show the model the channel's last few messages (see
	 * lib/mention/chatContext.ts), skipping anyone whose /privacy choices say
	 * no. On unless set to false. Others' plain messages only have text when
	 * the Message Content Intent is on in the Discord developer portal;
	 * without it the model still sees the bot's own messages, command runs
	 * and messages that tag the bot.
	 */
	MENTION_CHAT_CONTEXT?: boolean;
	/**
	 * After commands asked for by mention have run, have the model write the
	 * answer in its own words, in their language, from what the commands
	 * reported, instead of posting the commands' fixed texts (see
	 * lib/mention/naturalReply.ts). Only when the model read the request;
	 * the fixed texts are posted when it does not answer. On unless false.
	 */
	MENTION_NATURAL_REPLIES?: boolean;
	/**
	 * Also read plain messages that name the bot without tagging it ("amhra
	 * skip"), answering only those the model reads as a command; never
	 * without the model. Only the default for each server's mentionByName
	 * switch, which wins; on unless false. Works only where the Message
	 * Content Intent is on in the Discord developer portal, which the bot
	 * checks at start (lib/mention/messageContent.ts).
	 */
	MENTION_BY_NAME?: boolean;
	/**
	 * After the bot answers someone in chat, also read their next messages in
	 * that channel for this many seconds, with no tag, name or reply
	 * (lib/mention/followUps.ts); 60 unless set, 0 for never, and no
	 * more than the minute the privacy policy promises. Needs what
	 * MENTION_BY_NAME needs, and only where a server's mentionByName is on.
	 */
	MENTION_FOLLOW_UP_SECONDS?: number;
	/** The fine-tuned wake model; defaults to models/voice/kws-emhara */
	VOICE_WAKE_MODEL?: string;
	/** Its wake phrases; defaults to training/wake/keywords.txt */
	VOICE_WAKE_KEYWORDS?: string;
	/**
	 * The wake word classifier from amhra-wake's classifier/export.py (https://github.com/irisariuan/amhra-wake), e.g.
	 * models/voice/wake-classifier, to hear the name with instead of the wake
	 * model; VOICE_WAKE_MODEL and VOICE_WAKE_KEYWORDS are then unused. Unset
	 * by default: it is an experiment.
	 */
	VOICE_WAKE_CLASSIFIER?: string;
	/**
	 * Allow keeping the audio around each wake, for retraining the wake model.
	 * Members who turn voice clips off with `/privacy` have none kept; for
	 * everyone else they are on. On unless set to false.
	 */
	VOICE_COLLECT_WAKE_CLIPS?: boolean;
	/** Days to keep wake clips, 0 for always. Defaults to 90. */
	VOICE_WAKE_CLIP_DAYS?: number;
	/**
	 * Log what was heard after the name, for tuning the command matching. Off
	 * unless set: it writes what people said into the bot's log, and then only
	 * for members who allowed it with `/privacy`.
	 */
	VOICE_LOG_TRANSCRIPTS?: boolean;
	/**
	 * Say aloud what a voice command does: "Skipping.", "Playing bad guy.", in
	 * the language of the command. Off unless set. Uses whichever speech
	 * models `scripts/download-voice-models.sh --speech` put in models/voice.
	 * A model is loaded only to make a phrase not said before, and the fixed
	 * ones are saved under the cache, so it costs little after the first run;
	 * see the sidecar's `speech` module.
	 */
	VOICE_SPEECH?: boolean;
	/** CPU threads for making speech. Defaults to 1. */
	VOICE_SPEECH_THREADS?: number;
	/** Where speech is made, as `VOICE_RECOGNISER_PROVIDER`. Defaults to the CPU. */
	VOICE_SPEECH_PROVIDER?: ModelProvider;
	/** Chime in the call when the bot hears its name. On unless false. */
	VOICE_WAKE_CHIME?: boolean;
	/**
	 * The music's volume, as a fraction, from the name until the command has
	 * been heard. Defaults to 0.3; 1 leaves it alone.
	 */
	VOICE_DUCK_VOLUME?: number;
	/**
	 * The speech recogniser: "qwen3-0.6B" (the default), Qwen3-ASR 0.6B, in 30
	 * languages, but the sidecar then holds about 1.05GB, up to 1.65GB in use,
	 * and each command takes about seven times as long; or "qwen3-1.7B", the
	 * larger and more accurate Qwen3-ASR, whose weights are 2.4GB against 1GB;
	 * or "sensevoice", SenseVoice-Small, in five and about 600MB, for small
	 * machines; or "whisper-v3-turbo", Whisper large-v3-turbo with int8 encoder
	 * and decoder. A setting saved as "qwen3", from when there was one size,
	 * still means "qwen3-0.6B".
	 *
	 * Or "gemma-4-E2B" or "gemma-4-E4B": Gemma 4, a language model that takes
	 * audio. The sidecar does not load it: it sends each command's audio to
	 * the server at VOICE_INTENT_MODEL_URL (http://127.0.0.1:8085/v1 unless
	 * set), which the bot starts as llama.cpp's `llama-server` with that
	 * Gemma. With VOICE_INTENT_MODEL_URL set, the same model reads the
	 * command too, so one model is held instead of two.
	 */
	VOICE_RECOGNISER?:
		| "qwen3-0.6B"
		| "qwen3-1.7B"
		| "sensevoice"
		| "whisper-v3-turbo"
		| "gemma-4-E2B"
		| "gemma-4-E4B";
	/**
	 * With a Gemma VOICE_RECOGNISER, a second recogniser that hears every
	 * command first: "sensevoice" unless set, or "none". What it heard goes
	 * to Gemma with the audio, as a hint, and is the transcript used when
	 * Gemma has none (its server is still loading, or did not answer). It
	 * is loaded by the sidecar, so costs its memory on top: about 250MB for
	 * SenseVoice. Ignored with any other recogniser.
	 */
	VOICE_RECOGNISER_FALLBACK?: "sensevoice" | "qwen3-0.6B" | "qwen3-1.7B" | "whisper-v3-turbo" | "none";
	/**
	 * Where speech recognition runs. Core ML needs a sidecar built with
	 * `--features shared-onnxruntime`, on macOS; "gpu" is CUDA, and needs one
	 * built with `--features cuda-onnxruntime` against a sherpa-onnx GPU
	 * release. Otherwise it says so and stays on the CPU. Defaults to the
	 * CPU, which measured faster.
	 */
	VOICE_RECOGNISER_PROVIDER?: ModelProvider;
	/**
	 * Where the keyword spotter that hears the name runs, as
	 * `VOICE_RECOGNISER_PROVIDER`. The wake classifier only runs on the CPU.
	 * Defaults to the CPU.
	 */
	VOICE_WAKE_PROVIDER?: ModelProvider;
	/** Threads for speech recognition. Defaults to 2. */
	VOICE_RECOGNISER_THREADS?: number;
	/**
	 * Whether the helper bots share one wake word model ("pooled") or each
	 * load their own ("separate", the default).
	 */
	HELPER_WAKE_MODEL?: "pooled" | "separate";
	/**
	 * Whether the helper bots share one speech recognition model ("pooled",
	 * the default) or each load their own ("separate").
	 */
	HELPER_RECOGNISER_MODEL?: "pooled" | "separate";
	/**
	 * Minutes the speech recogniser's model (about 1GB for Qwen3-ASR) stays
	 * in memory with nothing to recognise. It loads on the first wake word,
	 * while the command is still being said. 0 loads it at startup and keeps
	 * it. Defaults to 10.
	 */
	VOICE_RECOGNISER_IDLE_MINUTES?: number;
	/**
	 * The language speech recognition listens for, in every server. "auto"
	 * (the default) guesses per command and takes short ones for the wrong
	 * language now and then; pinned, the others are not understood.
	 */
	VOICE_LANGUAGE?: "auto" | "en" | "zh" | "ja" | "ko" | "yue";
	/**
	 * How long after the name to wait for a command to start, in ms. Until
	 * something is said after the chime, a pause does not end the command
	 * either. Defaults to 2500.
	 */
	VOICE_WAIT_FOR_COMMAND_MS?: number;
	/** Silence that ends a command, in ms. Defaults to 500. */
	VOICE_END_SILENCE_MS?: number;
	/** The longest command, in ms. Defaults to 8000. */
	VOICE_MAX_COMMAND_MS?: number;
	/**
	 * How long what each member says to the bot is remembered, in ms, for
	 * the next request to lean on ("a bit louder", "the other one", the
	 * reply to a question back). Defaults to 60000.
	 */
	VOICE_MEMORY_MS?: number;
	/**
	 * An OpenAI-compatible server on this machine, as `http://host:port/v1`,
	 * whose model decides what every voice command asks for. Unset, or when
	 * the server does not answer, only command names said first are understood.
	 */
	VOICE_INTENT_MODEL_URL?: string;
	/**
	 * The model that server should use. Defaults to Qwen3 4B: in MLX on Apple
	 * silicon, as a llama.cpp GGUF elsewhere. With a Gemma VOICE_RECOGNISER it
	 * defaults to that Gemma, as a GGUF, and must be a model that takes audio.
	 */
	VOICE_INTENT_MODEL?: string;
	/**
	 * Start that server when the URL is on this machine and nothing answers
	 * there: `mlx_lm.server` on Apple silicon, llama.cpp's `llama-server`
	 * elsewhere. On unless set to false.
	 */
	VOICE_INTENT_MODEL_SERVE?: boolean;
	/**
	 * The most tokens the model may answer a voice command with. Defaults to
	 * 600: several commands, or a few spoken sentences. An answer cut off at
	 * the limit is not one the bot can read.
	 */
	VOICE_INTENT_MAX_TOKENS?: number;
	/**
	 * How long the model has to answer a voice command, in milliseconds,
	 * before the bot stops waiting and goes by command names. Defaults to
	 * 10000.
	 */
	VOICE_INTENT_TIMEOUT_MS?: number;
	/**
	 * Where the server the bot starts runs the model: "cpu" is `llama-server`
	 * with no layers on the GPU (on Apple silicon too, instead of MLX, so a
	 * VOICE_INTENT_MODEL set to an MLX model will not load), "gpu" all of
	 * them, and "coreml", which neither runs, the CPU. Unset leaves it to the
	 * runtime: MLX on Apple silicon, llama.cpp's own choice elsewhere.
	 */
	VOICE_INTENT_PROVIDER?: ModelProvider;
}

/** Where a model runs. */
export type ModelProvider = "cpu" | "gpu" | "coreml";
