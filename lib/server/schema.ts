import z from "zod";
import { SongEditType } from "./event";
import { isYouTubePlaylist, isYouTubeVideo } from "../youtube";
import { isMusicLink } from "../musicLinkPlan";
import { Language } from "../interaction";
import { MAX_GAP_MS, MAX_LEAD_IN_MS, MAX_QUEUES } from "../voice/queuePlan";
import { MAX_SPEED, MIN_SPEED } from "../voice/nativePlan";

// Queue item (from custom.ts)
export const QueueItemSchema = z.object({
	url: z.url(),
	repeating: z.boolean(),
	seek: z.number().nonnegative().optional(),
	// Kept through a reorder from the dashboard. Zod drops keys a schema does
	// not name, so without these every reorder wiped the titles and lengths
	// the timeline draws from, and the lead-ins songs were placed with.
	gapBeforeMs: z.number().nonnegative().max(MAX_LEAD_IN_MS).optional(),
	title: z.string().optional(),
	durationMs: z.number().nonnegative().nullable().optional(),
	resumed: z.boolean().optional(),
});

// Actions without meaningful detail (you pass {}):
const Base = {
	guildId: z.string().min(1, "guildId required"),
	/** The helper bot whose player it is; the main bot's when left out */
	helperId: z.string().min(1).optional(),
};

const PauseSchema = z.object({
	action: z.literal(SongEditType.Pause),
	...Base,
});
const ResumeSchema = z.object({
	action: z.literal(SongEditType.Resume),
	...Base,
});
const StopSchema = z.object({
	action: z.literal(SongEditType.Stop),
	...Base,
});
/**
 * What is done to the playing song names it by the link the caller saw, so
 * that it is turned down once another plays (409 `song-changed`), rather than
 * done to that one. Left out by older dashboards.
 */
const SeenSong = z.string().min(1).max(2048).optional();
const OnSeenSong = z.object({ url: SeenSong }).optional();

const SkipSchema = z.object({
	action: z.literal(SongEditType.Skip),
	...Base,
	detail: OnSeenSong,
});
const QuitSchema = z.object({
	action: z.literal(SongEditType.Quit),
	...Base,
});
const MuteSchema = z.object({
	action: z.literal(SongEditType.Mute),
	...Base,
});
const UnmuteSchema = z.object({
	action: z.literal(SongEditType.Unmute),
	...Base,
});

const SkipSegmentSchema = z.object({
	action: z.literal(SongEditType.SkipSegment),
	...Base,
	detail: OnSeenSong,
});

// SetTime: needs detail.sec >= 0
const SetTimeSchema = z.object({
	action: z.literal(SongEditType.SetTime),
	...Base,
	detail: z.object({
		sec: z.number().int().nonnegative(),
		url: SeenSong,
	}),
});

// AddSong: requires detail.url
const AddSongSchema = z.object({
	action: z.literal(SongEditType.AddSong),
	...Base,
	detail: z.object({
		url: z
			.string()
			.refine(
				(u) => isYouTubeVideo(u),
				"Must be a valid YouTube video URL",
			),
		force: z.boolean().default(false),
		seek: z.number().nonnegative().optional()
	}),
});

/**
 * AddPlaylist: queue every video of a YouTube playlist, or every song of a
 * Spotify or Apple Music link, each found on YouTube by the bot.
 *
 * `next` puts the set at the head of the queue, the dashboard's equivalent of
 * `/play next:true`. The videos are resolved server-side, so the dashboard only
 * has to hand over the link the user pasted.
 */
const AddPlaylistSchema = z.object({
	action: z.literal(SongEditType.AddPlaylist),
	...Base,
	detail: z.object({
		url: z
			.string()
			.refine(
				(u) => isYouTubePlaylist(u) || isMusicLink(u),
				"Must be a YouTube playlist, Spotify or Apple Music URL",
			),
		next: z.boolean().default(false),
		force: z.boolean().default(false),
	}),
});

// RemoveSong: requires detail.index; `url` is the song seen there, which is
// found by it when the queue has moved since (409 `song-gone` when it is gone)
const RemoveSongSchema = z.object({
	action: z.literal(SongEditType.RemoveSong),
	...Base,
	detail: z.object({
		index: z.number().int().nonnegative(),
		url: SeenSong,
	}),
});

// RemoveRadioSong: takes a song off the radio's list, by its link as the
// list changes on its own
const RemoveRadioSongSchema = z.object({
	action: z.literal(SongEditType.RemoveRadioSong),
	...Base,
	detail: z.object({
		url: z.string().min(1).max(2048),
	}),
});

/**
 * The slider is still held: the sound follows it, and the volume it is let go
 * at comes after, without this.
 */
const Dragging = z.boolean().optional();

// SetVolume: detail is a number (0..2) directly in body per core.ts logic
const SetVolumeSchema = z.object({
	action: z.literal(SongEditType.SetVolume),
	...Base,
	detail: z.object({
		volume: z.number().nonnegative().max(5, "Volume must be <= 5"),
		dragging: Dragging,
	}),
});

/**
 * SetCrossfade: the live per-guild version of the CROSSFADE_IN_MS setting.
 *
 * Bounded the same way the global setting is — a fade longer than a short
 * track would never finish before the next one began — and both halves are
 * optional so a slider can move one without knowing about the other.
 */
const SetCrossfadeSchema = z.object({
	action: z.literal(SongEditType.SetCrossfade),
	...Base,
	detail: z
		.object({
			crossfadeMs: z.number().int().min(0).max(15_000).optional(),
			skipFadeMs: z.number().int().min(0).max(5_000).optional(),
		})
		.refine(
			(detail) =>
				detail.crossfadeMs !== undefined || detail.skipFadeMs !== undefined,
			{ message: "Give at least one of crossfadeMs or skipFadeMs" },
		),
});

// SetQueue: requires array of queue items. `before` is the links of the queue
// as the caller saw it, so that what others changed since is kept
const SetQueueSchema = z.object({
	action: z.literal(SongEditType.SetQueue),
	...Base,
	detail: z.object({
		queue: z.array(QueueItemSchema).min(1),
		before: z.array(z.string().max(2048)).optional(),
	}),
});

// Loop: expects boolean
const LoopSchema = z.object({
	action: z.literal(SongEditType.Loop),
	...Base,
	detail: z.object({
		loop: z.boolean(),
	}),
});

// AutoSuggest (radio mode): expects boolean
const AutoSuggestSchema = z.object({
	action: z.literal(SongEditType.AutoSuggest),
	...Base,
	detail: z.object({
		autoSuggest: z.boolean(),
	}),
});

// AutoSkip (skipping non-music parts by itself): expects boolean
const AutoSkipSchema = z.object({
	action: z.literal(SongEditType.AutoSkip),
	...Base,
	detail: z.object({
		autoSkip: z.boolean(),
	}),
});

/**
 * The mix: tracks played on top of the queue, each at its own level and with
 * a queue of its own. Volumes are linear like SetVolume's, and a track is
 * named by the id `getData` reports, which stays the same while others come
 * and go. A song on a track's queue is named by its index there, with the URL
 * the caller saw at it, so a queue that moved in the meantime is searched for
 * it rather than acting on whatever took its place.
 */
const MixVolume = z.number().nonnegative().max(5, "Volume must be <= 5");
const MixGap = z.number().nonnegative().max(MAX_GAP_MS, `Gap must be <= ${MAX_GAP_MS}ms`);
/** A song's own silence before it, from where it was dropped on the timeline. */
const MixLeadIn = z
	.number()
	.nonnegative()
	.max(MAX_LEAD_IN_MS, `Lead-in must be <= ${MAX_LEAD_IN_MS}ms`);
const TrackId = z.string().min(1);

const TrackSettings = z.object({
	volume: MixVolume.optional(),
	gapMs: MixGap.optional(),
	loop: z.boolean().optional(),
});

/** The queue's track's own level within the mix, under the overall volume. */
const SetMainVolumeSchema = z.object({
	action: z.literal(SongEditType.SetMainVolume),
	...Base,
	detail: z.object({ volume: MixVolume }),
});

/**
 * A queue's playback speed, 0 to 10 on a 0.01 step, pitch kept; 0 holds it
 * silent. Queue 1 when `track` is left out. Only the sidecar can do it.
 */
const SetSpeedSchema = z.object({
	action: z.literal(SongEditType.SetSpeed),
	...Base,
	detail: z.object({
		speed: z.number().min(MIN_SPEED).max(MAX_SPEED, `Speed must be <= ${MAX_SPEED}`),
		track: TrackId.optional(),
	}),
});

/** A new, silent track, for songs to be queued or moved onto. */
const AddMixTrackSchema = z.object({
	action: z.literal(SongEditType.AddMixTrack),
	...Base,
	detail: TrackSettings.default({}),
});

const RemoveMixTrackSchema = z.object({
	action: z.literal(SongEditType.RemoveMixTrack),
	...Base,
	detail: z.object({ track: TrackId }),
});

/** Change any of a track's volume, gap and loop; what is left out stays. */
const SetMixTrackSchema = z.object({
	action: z.literal(SongEditType.SetMixTrack),
	...Base,
	/** Any queue, "1" included; `paused` holds or releases just that one. */
	detail: TrackSettings.extend({ track: TrackId, paused: z.boolean().optional(), dragging: Dragging }),
});

/** Move a track on to its next song now, cutting short any gap. */
const SkipMixTrackSchema = z.object({
	action: z.literal(SongEditType.SkipMixTrack),
	...Base,
	detail: z.object({ track: TrackId, url: SeenSong }),
});

/**
 * Queue a video on a track, at `index` or the end, or on a new track made
 * with the settings given when `track` is left out.
 */
const AddMixSongSchema = z.object({
	action: z.literal(SongEditType.AddMixSong),
	...Base,
	detail: TrackSettings.extend({
		url: z
			.string()
			.refine((u) => isYouTubeVideo(u), "Must be a valid YouTube video URL"),
		track: TrackId.optional(),
		index: z.number().int().nonnegative().optional(),
	}),
});

const RemoveMixSongSchema = z.object({
	action: z.literal(SongEditType.RemoveMixSong),
	...Base,
	detail: z.object({
		track: TrackId,
		index: z.number().int().nonnegative(),
		url: z.string().optional(),
	}),
});

/**
 * Where a song is moved from or to: a track's queue by id, or `null` for the
 * guild's own queue. As a destination, `"new"` is a track made for it.
 */
const MixPlace = z.object({
	track: TrackId.nullable(),
	index: z.number().int().nonnegative(),
});

/**
 * Drag a queued song anywhere: along its track, onto another, into the
 * guild's queue, or out of it onto a track. `url` is what the caller saw at
 * `from`. On a track, `to.gapMs` sets where it starts, as silence after what
 * comes before it.
 */
const MoveMixSongSchema = z.object({
	action: z.literal(SongEditType.MoveMixSong),
	...Base,
	detail: z.object({
		from: MixPlace,
		to: MixPlace.extend({
			index: z.number().int().nonnegative().optional(),
			/**
			 * Silence before it at its new place, in place of the track's gap:
			 * how the editor lines a song up on its timeline. Ignored for the
			 * guild's queue, which plays back to back.
			 */
			gapMs: MixLeadIn.optional(),
		}),
		url: z.string().optional(),
	}),
});

// Discriminated union on action
export const SongEditRequestSchema = z.discriminatedUnion("action", [
	PauseSchema,
	ResumeSchema,
	StopSchema,
	SkipSchema,
	QuitSchema,
	MuteSchema,
	UnmuteSchema,
	SetTimeSchema,
	AddSongSchema,
	AddPlaylistSchema,
	RemoveSongSchema,
	RemoveRadioSongSchema,
	SetVolumeSchema,
	SetCrossfadeSchema,
	SetQueueSchema,
	LoopSchema,
	AutoSuggestSchema,
	AutoSkipSchema,
	SkipSegmentSchema,
	SetMainVolumeSchema,
	SetSpeedSchema,
	AddMixTrackSchema,
	RemoveMixTrackSchema,
	SetMixTrackSchema,
	SkipMixTrackSchema,
	AddMixSongSchema,
	RemoveMixSongSchema,
	MoveMixSongSchema,
]);

// Inferred Type
export type SongEditRequest = z.infer<typeof SongEditRequestSchema>;

/**
 * A video to cut in at `at` (epoch milliseconds). Without `at`, only an
 * upcoming premiere is accepted, timed to its start.
 */
export const ScheduleAddSchema = z.object({
	...Base,
	url: z
		.string()
		.refine((u) => isYouTubeVideo(u), "Must be a valid YouTube video URL"),
	at: z.number().int().positive().optional(),
	/** The queue to cut in on; 1 if left out */
	queue: z.number().int().min(1).max(MAX_QUEUES).optional(),
});

/** Answer a pending schedule: drop it, or queue it next instead of cutting in. */
export const ScheduleRespondSchema = z.object({
	...Base,
	id: z.string().min(1),
	action: z.enum(["cancel", "queue"]),
});

/** A one-off maintenance window from the dashboard. */
export const MaintenanceScheduleSchema = z.object({
	/** Minutes from now, up to a week. */
	inMinutes: z.number().int().min(0).max(60 * 24 * 7),
	minutes: z.number().int().min(1).max(240).default(15),
	reason: z.string().trim().max(200).optional(),
});


/**
 * The editable global bot configuration. Required fields mirror
 * `data/settingSchema.json`; the remaining documented settings are optional
 * so existing installations can upgrade without first adding every key.
 *
 * Credentials are deliberately absent: they live in `.env` and are read through
 * `lib/secrets.ts`, so the dashboard can neither read them back nor overwrite
 * them with a PATCH.
 */
function validTimeZone(zone: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: zone });
		return true;
	} catch {
		return false;
	}
}

export const GlobalSettingSchema = z
	.object({
		CLIENT_ID: z.string(),
		REDIRECT_URI: z.string(),
		RATE_LIMIT: z.number().int().optional(),
		DETAIL_LOGGING: z.boolean().optional(),
		QUEUE_SIZE: z.number().int().optional(),
		TEST_CLIENT_ID: z.string().optional(),
		PORT: z.number().int().min(0).max(65535).optional(),
		WEBSITE: z.string().nullable().optional(),
		HTTPS: z.boolean().optional(),
		VOLUME_MODIFIER: z.number().optional(),
		NORMALIZE_VOLUME: z.boolean().optional(),
		AUTO_LEAVE: z.number().optional(),
		AUTO_LEAVE_ALONE: z.number().optional(),
		AUTO_UPGRADE: z.boolean().optional(),
		VOICE_UPGRADE_PER_SERVER: z.boolean().optional(),
		// Empty turns the repeating window off; a bad time would never fire.
		MAINTENANCE_TIME: z
			.string()
			.regex(/^(|([01]?\d|2[0-3]):[0-5]\d)$/)
			.optional(),
		MAINTENANCE_TIMEZONE: z
			.string()
			.refine((zone) => zone === "" || validTimeZone(zone), "unknown time zone")
			.optional(),
		MAINTENANCE_DAYS: z.array(z.enum(["sun", "mon", "tue", "wed", "thu", "fri", "sat"])).optional(),
		MAINTENANCE_MINUTES: z.number().int().min(1).max(240).optional(),
		MAINTENANCE_ANNOUNCE_MINUTES: z.number().int().min(0).max(1440).optional(),
		MAINTENANCE_ONLY_WITH_UPDATE: z.boolean().optional(),
		USE_COOKIES: z.boolean().optional(),
		MAX_CACHE_IN_GB: z.number().positive().optional(),
		// Bounded rather than merely positive: a fade longer than the shortest
		// plausible track would never finish before the next one started.
		CROSSFADE_IN_MS: z.number().int().min(0).max(15_000).optional(),
		SKIP_FADE_IN_MS: z.number().int().min(0).max(5_000).optional(),
		NATIVE_FETCH_BIN: z.string().optional(),
		USE_BROWSER_FETCH: z.boolean().optional(),
		BROWSER_BIN: z.string().optional(),
		NATIVE_NO_CACHE: z.boolean().optional(),
		DIRECT_STREAM_OVER_MB: z.number().min(0).optional(),
		NATIVE_VOICE_BIN: z.string().optional(),
		AUTO_SCHEDULE_PREMIERES: z.boolean().optional(),
		LYRICS_DELAY_MS: z.number().int().min(-10_000).max(10_000).optional(),
		VOICE_COMMANDS: z.boolean().optional(),
		MENTION_COMMANDS: z.boolean().optional(),
		MENTION_CHAT_CONTEXT: z.boolean().optional(),
		MENTION_NATURAL_REPLIES: z.boolean().optional(),
		MENTION_BY_NAME: z.boolean().optional(),
		MENTION_FOLLOW_UP_SECONDS: z.number().int().min(0).max(60).optional(),
		VOICE_WAKE_MODEL: z.string().optional(),
		VOICE_WAKE_KEYWORDS: z.string().optional(),
		VOICE_WAKE_CLASSIFIER: z.string().optional(),
		VOICE_COLLECT_WAKE_CLIPS: z.boolean().optional(),
		VOICE_WAKE_CLIP_DAYS: z.number().int().min(0).optional(),
		VOICE_LOG_TRANSCRIPTS: z.boolean().optional(),
		VOICE_SPEECH: z.boolean().optional(),
		VOICE_SPEECH_THREADS: z.number().int().min(1).max(32).optional(),
		VOICE_WAKE_CHIME: z.boolean().optional(),
		VOICE_DUCK_VOLUME: z.number().min(0).max(1).optional(),
		// "qwen3" is what qwen3-0.6B was called when it was the only size.
		VOICE_RECOGNISER: z
			.preprocess(
				(value) => (value === "qwen3" ? "qwen3-0.6B" : value),
				z.enum(["qwen3-0.6B", "qwen3-1.7B", "sensevoice", "whisper-v3-turbo", "gemma-4-E2B", "gemma-4-E4B"]),
			)
			.optional(),
		VOICE_RECOGNISER_FALLBACK: z
			.enum(["sensevoice", "qwen3-0.6B", "qwen3-1.7B", "whisper-v3-turbo", "none"])
			.optional(),
		VOICE_RECOGNISER_PROVIDER: z.enum(["cpu", "gpu", "coreml"]).optional(),
		VOICE_WAKE_PROVIDER: z.enum(["cpu", "gpu", "coreml"]).optional(),
		VOICE_SPEECH_PROVIDER: z.enum(["cpu", "gpu", "coreml"]).optional(),
		VOICE_INTENT_PROVIDER: z.enum(["cpu", "gpu", "coreml"]).optional(),
		VOICE_RECOGNISER_THREADS: z.number().int().min(1).max(32).optional(),
		HELPER_WAKE_MODEL: z.enum(["pooled", "separate"]).optional(),
		HELPER_RECOGNISER_MODEL: z.enum(["pooled", "separate"]).optional(),
		VOICE_RECOGNISER_IDLE_MINUTES: z.number().int().min(0).max(1440).optional(),
		VOICE_LANGUAGE: z.enum(["auto", "en", "zh", "ja", "ko", "yue"]).optional(),
		VOICE_WAIT_FOR_COMMAND_MS: z.number().int().min(500).max(10000).optional(),
		VOICE_END_SILENCE_MS: z.number().int().min(200).max(3000).optional(),
		VOICE_MAX_COMMAND_MS: z.number().int().min(2000).max(20000).optional(),
		VOICE_MEMORY_MS: z.number().int().min(15000).max(600000).optional(),
		VOICE_INTENT_MODEL_URL: z.string().optional(),
		VOICE_INTENT_MODEL: z.string().optional(),
		VOICE_INTENT_MODEL_SERVE: z.boolean().optional(),
		VOICE_INTENT_MAX_TOKENS: z.number().int().min(16).max(4096).optional(),
		VOICE_INTENT_TIMEOUT_MS: z.number().int().min(1000).max(120000).optional(),
	})
	.passthrough();
/** A change to someone's privacy choices from the dashboard. */
export const PrivacyUploadSchema = z
	.object({
		voiceCommands: z.boolean(),
		listenHistory: z.boolean(),
		usageHistory: z.boolean(),
		wakeClips: z.boolean(),
		transcriptLogs: z.boolean(),
		voiceMemory: z.boolean(),
		chatContext: z.boolean(),
		/** Back to the default, as if never chosen. */
		$unset: z.array(z.enum(["voiceCommands", "listenHistory", "usageHistory", "wakeClips", "transcriptLogs", "voiceMemory", "chatContext"])),
	})
	.partial()
	.strict();

const voiceLanguage = z.enum(["en", "zh", "yue", "ja", "ko"]);
const personalKey = z.enum([
	"startRadio",
	"startLoop",
	"startAutoSkip",
	"language",
	"showTranscript",
	"spokenAnswers",
	"voiceLanguages",
	"voiceOutputLanguage",
]);

/**
 * A change to someone's own settings from the dashboard (lib/personalSettings.ts).
 * null, or a key in $unset, puts a setting back to its default. The old
 * names (autoSuggest, loop, autoSkip) from dashboards before this are read
 * as the start choices.
 */
export const PersonalSettingUploadSchema = z
	.object({
		startRadio: z.boolean().nullable(),
		startLoop: z.boolean().nullable(),
		startAutoSkip: z.boolean().nullable(),
		language: z.enum(["en", "zhTw", "ja", "ko"]).nullable(),
		showTranscript: z.boolean().nullable(),
		spokenAnswers: z.boolean().nullable(),
		voiceLanguages: z.array(voiceLanguage).max(5).nullable(),
		voiceOutputLanguage: voiceLanguage.nullable(),
		$unset: z.array(personalKey),
		autoSuggest: z.boolean(),
		loop: z.boolean(),
		autoSkip: z.boolean(),
	})
	.partial()
	.strict();

/** What to delete from the dashboard. */
export const PrivacyForgetSchema = z.object({
	what: z.enum(["listenHistory", "usageHistory", "wakeClips", "all"]),
});
