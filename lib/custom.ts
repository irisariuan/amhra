import type { AudioResource } from "@discordjs/voice";
import {
	AudioPlayer,
	AudioPlayerStatus,
	type CreateAudioPlayerOptions,
} from "@discordjs/voice";
import { Channel, Client, Message, type ClientOptions } from "discord.js";
import { cachedVideoDetails, getYouTubeVideoId, type YouTubeChannel, type YouTubeVideo } from "./youtube";
import { SearchCache } from "./cache";
import { logger } from "./log/logger";
import { readSetting } from "./setting";
import { createResource, Stream } from "./voice/core";
import type { VolumeControl } from "./voice/volume";
import { isSeekable } from "./voice/opusStream";
import { Segment, sendSkipMessage } from "./voice/segment";
import { segmentAt, upcomingSegments } from "./voice/segmentTiming";
import {
	armNext,
	voiceChannelOf,
	nativePause,
	nativePlay,
	nativeRemoveQueue,
	nativeResume,
	nativeSeek,
	nativeSetQueueVolume,
	nativeSetVolume,
	nativeSkip,
	nativeStop,
	nativePushNormalize,
	nativeSetFades,
	nativeSetSpeed,
	nativeVoiceActive,
} from "./voice/native";
import { fadeSettings } from "./voice/sidecar";
import { serverLocked, serverValue } from "./serverSetting";
import { personalStart } from "./personalSettings";
import { userSetting } from "./userSetting";
import { nextFades, syncedFades, type Fades } from "./voice/fades";
import { LoadDropped, type Loading, type LoadingData, type ToLoad } from "./voice/loading";
import { nativeFetchStage } from "./voice/nativeFetch";
import { MAX_TRIES, SHOW_LOADING_MS, StallWatch } from "./voice/stallPlan";
import { NativePlayback, clampSpeed, shouldSendPlay, wallDelay } from "./voice/nativePlan";
import {
	dueIn,
	gainFromPercent,
	MAX_QUEUES,
	type QueueWait,
} from "./voice/queuePlan";
import { dropExtraQueues, extraQueues } from "./voice/queues";
import { prefetch } from "./voice/stream";
import { Language } from "./interaction";
import { clearRadioPicks, isRadioPick, listenersOf, markRadioPick, noteTrackStart } from "./voice/listenHistory";
import { topUpRadio } from "./voice/suggest";
import { learnPlaying } from "./songInfo";
import { keeps247Channel } from "./voice/alwaysOnSetting";
import { announceBanned, songBanFor, songFacts } from "./songBan";
import { announceRefused, cachedVerdict, refusalEntry, reviewAfterStart, reviewAhead, reviewSongOf, reviewSongOfUrl } from "./aiReview";
import { announceLimited, countPlay, limitHit, prejudgeTopics } from "./playLimit";
import { tooLongHere } from "./moderation";
import { announceModerated } from "./moderationNotice";
import { modLog } from "./modLog";

const log = logger("player");

/** A song that ends with more than this left did not end by itself. */
const CUT_OFF_MS = 5_000;

/** After this many songs in a row could not be loaded, the queue stops and keeps the rest. */
const MAX_FAILURES = 3;
/** Failures longer ago than this say nothing about the next song. */
const FAILURES_FORGOTTEN_MS = 30_000;

const setting = readSetting();

export interface Resource {
	/** The radio picked it, not a member */
	radio?: boolean;
	channel: YouTubeChannel;
	title: string;
	details: YouTubeVideo;
	url: string;
	startFrom?: number;
	segments: Segment[] | null;
	/** The rest of a track a cut-in interrupted: already counted as a listen. */
	resumed?: boolean;
	/**
	 * The cache id, which is what the sidecar plays by.
	 *
	 * Only the native path needs it; the discord.js path already holds an open
	 * stream and never looks the track up again.
	 */
	videoId?: string;
	/**
	 * The three below belong to the discord.js path and are absent in native
	 * mode, where no audio passes through this process at all.
	 */
	resource?: AudioResource<unknown>;
	volume?: VolumeControl;
	stream?: Stream;
}

export interface SongDataPacket {
	song: {
		link: string;
		channel?: string;
		duration: number;
		title?: string;
		thumbnails: string[];
		startFrom: number;
		startTime: number;
	} | null;
	/** The song being fetched to play, while nothing plays yet. */
	loading: LoadingData | null;
	/**
	 * Set while the song stands still because its audio does not come: since
	 * when. `song.startFrom` is where it stands then.
	 */
	stalled: { since: number } | null;
	/**
	 * How far the playing song is fetched, in its own milliseconds: nothing
	 * from there on can be jumped to yet. Null once all of it is there, or
	 * when that is not known.
	 */
	fetchedMs: number | null;
	queue: QueueItem[];
	/**
	 * What the radio plays once `queue` is empty, next first. Empty while the
	 * radio is off.
	 */
	radioQueue: RadioPick[];
	volume: number;
	isPlaying: boolean;
	history: string[];
	useYoutubeDl: boolean;
	canSeek: boolean;
	/** How long the seam between two tracks is mixed over, in milliseconds. */
	crossfadeMs: number;
	/** The shorter fade used when a track is skipped rather than ending. */
	skipFadeMs: number;
	/**
	 * Whether fades can do anything here.
	 *
	 * Only the sidecar mixes two tracks; on the @discordjs/voice path both
	 * values above are accepted and ignored, so a dashboard should show the
	 * control as unavailable rather than let someone set a fade that is
	 * silently dropped.
	 */
	canCrossfade: boolean;
	/** Queue 1's playback speed, 0 to 10; the song clock runs this much faster. */
	speed: number;
	/** Only the sidecar can change speed, so a dashboard should hide it otherwise. */
	canSpeed: boolean;
	paused: boolean;
	pausedInMs: number;
	pausedTimestamp: number;
	isMuting: boolean;
	loop: boolean;
	autoSuggest: boolean;
	/** Whether non-music parts are skipped by themselves. */
	autoSkip: boolean;
	/** Where the non-music part playing now ends, in seconds into the song. */
	skipToTimestamp: number | null;
	/** The playing song's non-music parts, each from and to in seconds. */
	nonMusic: [number, number][];
	/**
	 * Whether songs can be mixed in over the queue. Like fades, only the
	 * sidecar can do it, so a dashboard should hide the controls otherwise.
	 */
	canMix: boolean;
	/** Silence the queue leaves between its songs, in milliseconds. */
	gapMs: number;
	/**
	 * Every queue the guild has, queue 1 first, each as one lane of the
	 * dashboard's editor and all in the same shape. Queue 1's `volume` here is
	 * its own level, like `mix.mainVolume`; `volume` above is the bot's.
	 */
	queues: QueueLane[];
	/**
	 * Tracks playing on top of the queue, each with a queue of its own.
	 * Volumes are linear, like `volume`; times are milliseconds, measured as
	 * the packet was made.
	 */
	mix: {
		/** The queue track's own level, under `volume`. */
		mainVolume: number;
		maxTracks: number;
		tracks: QueueLane[];
	};
}

/** One queue as a lane of the dashboard's editor. */
export interface QueueLane {
	/** Its number, as a string: "1" and up. */
	id: string;
	/** Its own level, linear, under the bot's volume. */
	volume: number;
	/** Its playback speed, 0 to 10: `playing.positionMs` moves this fast. */
	speed: number;
	gapMs: number;
	loop: boolean;
	paused: boolean;
	/** Standing still because its audio does not come. */
	stalled: boolean;
	playing: (MixSongData & { positionMs: number }) | null;
	/** Being fetched to play next. */
	loading: MixSongData | null;
	queue: MixSongData[];
	/** Until the next song starts, while the queue waits out its gap. */
	dueInMs: number | null;
}

export interface MixSongData {
	/** Null when it was queued without being looked up, as `/play` queues do. */
	title: string | null;
	url: string;
	durationMs: number | null;
	/** Silence before it in place of the track's gap, or null for the track's. */
	gapBeforeMs?: number | null;
}

export class CustomClient extends Client {
	/**
	 * @description GuildID, AudioPlayer
	 */
	player: Map<string, CustomAudioPlayer>;
	cache: SearchCache;

	constructor(clientOpt: ClientOptions) {
		super(clientOpt);
		this.player = new Map();
		this.cache = new SearchCache();
	}
}

export interface QueueItem {
	url: string;
	repeating: boolean;
	/**
	 * Seconds to start from. Set on a track a scheduled play cut in over, so it
	 * picks up where it was interrupted rather than from the top.
	 */
	seek?: number;
	/** Put back after a cut-in: the rest of a track already started. */
	resumed?: boolean;
	/**
	 * Silence before it in place of the queue's gap: set by where it was put
	 * on the dashboard's timeline, to line it up with another queue.
	 */
	gapBeforeMs?: number;
	/** Known when it was queued from a lookup, for a timeline that needs lengths. */
	title?: string;
	/** Milliseconds; absent or null when the length was not known. */
	durationMs?: number | null;
	/** The Discord id of who added it, for the per-person queue limit. */
	by?: string;
}

/** A song the radio picked, waiting for the queue to run out. */
export interface RadioPick extends QueueItem {
	title: string;
	channel?: string;
	/** Why it was picked, fit to show in this server (lib/voice/radioPlan.ts `localReason`). */
	reason?: string;
}

export interface AudioPlayerSetting {
	autoSkipSegment: boolean;
	looping: boolean;
	volumeNormalization: boolean;
	autoSuggest: boolean;
}

export class CustomAudioPlayer extends AudioPlayer {
	guildId: string;
	/**
	 * Which of the guild's queues this is. Queue 1 is the one `/play` fills and
	 * lives in `client.player`; the others are mixed in over it by the
	 * sidecar, each a full player like this one (lib/voice/queues.ts).
	 */
	readonly queueId: number;
	/** Silence between one song ending and the next starting. */
	gapMs: number;
	/**
	 * Since when, and after what, the queue has been waiting for its next
	 * song: a gap or a lead-in being waited out. Ended by the sweep in
	 * lib/voice/core.ts once the song is due.
	 */
	wait: QueueWait | null;
	/** The song being got ready to play, if one is: see {@link load}. */
	loading: Loading | null = null;
	/** Whether the playing song's audio comes, or it stands still. */
	readonly stall = new StallWatch();
	/** The track ending now was skipped, which cuts the gap after it short. */
	skipping: boolean;
	/** Set once the queue has been dropped, so a fetch still running for it plays nothing. */
	closed: boolean;
	/**
	 * Counts the times the player was reset (stopped, left, dropped). Work
	 * that outlives a reply, such as queueing a music link's songs, notes it
	 * when it starts and stops once it has changed.
	 */
	generation: number;
	/**
	 * The radio's next songs, apart from the queue: they play only while it is
	 * empty (`upNext`). Filled by lib/voice/suggest.ts `topUpRadio`.
	 */
	radioQueue: RadioPick[];
	/** Links taken off the radio's list, which it leaves out until the player is reset. */
	radioRemoved: Set<string>;
	/**
	 * Queue 1's own level in percent, under `volume`, which on queue 1 is the
	 * whole guild's. On the other queues `volume` is their own level already.
	 */
	mainVolume: number;

	volume: number;
	isMuting: boolean;
	/** Playback speed, 0 to 10, pitch kept. 0 holds the track silent. */
	speed: number;

	/**
	 * @description If the player is playing song (true even when paused)
	 */
	isPlaying: boolean;
	/**
	 * @description Current playing resource or the last played resource
	 */
	nowPlaying: Resource | null;

	/**
	 * @description URL of the music queued
	 */
	queue: QueueItem[];
	/**
	 * @description Distinctive URL of the music played
	 */
	history: string[];

	isPaused: boolean;
	/**
	 * @description Timestamp when the music is paused (or last paused)
	 */
	pauseTimestamp: number;
	/**
	 * @description Sum of time in ms for paused duration (only is accurate when playing, update at unpause)
	 */
	pauseCounter: number;

	/**
	 * @description Time in ms where the music to be started to play
	 */
	startFrom: number;
	/**
	 * @description Timestamp when the music is played
	 */
	startTime: number;

	/**
	 * When this player was first seen idle, and when the bot was first seen
	 * alone in its channel. Both are owned by the leave sweep (lib/voice/leave.ts)
	 * — null means the corresponding clock is not running.
	 */
	idleSince: number | null;
	aloneSince: number | null;
	songSegmentsTimeoutArray: NodeJS.Timeout[];

	channel: Channel | null;

	/**
	 * @description Accumulative counter for music played
	 */
	playCounter: number;
	customSetting: Partial<AudioPlayerSetting>;
	/** The server starts sessions looping, and this one's first song has not played yet. */
	private loopFromStart = false;
	/** Whose own start choices this session took, once: see {@link startedBy}. */
	private startedFor: string | null = null;
	/**
	 * What {@link startedBy} wrote, each with the value it replaced, for
	 * {@link startFailed} to put back.
	 */
	private beforeStart: {
		setting: { key: keyof AudioPlayerSetting; before: boolean | undefined; wrote: boolean }[];
		loopFromStart?: { before: boolean; wrote: boolean };
	} | null = null;

	activeSkipMessage: Message | null;
	/**
	 * The segment a skip message is being shown for, claimed before the
	 * message is sent, so two callers reaching the same segment at once (the
	 * segment timer and the play command, for a track opening with an intro)
	 * send one message between them.
	 */
	skipMessageFor: string | null;
	currentLanguage: Language;

	/**
	 * The sidecar's state, on a player that drives it, and null on one driving
	 * @discordjs/voice.
	 *
	 * Decided once, when the player is created, so a flag flipped mid-song
	 * cannot leave one half of a player talking to the wrong backend.
	 */
	readonly nativePlayback: NativePlayback | null;

	/** Whether this player drives the Rust sidecar instead of @discordjs/voice. */
	get native() {
		return this.nativePlayback !== null;
	}

	/** Milliseconds the seam between two tracks is mixed over. Zero is a cut. */
	crossfadeMs: number;
	/** The shorter fade for a skip, which should feel immediate, not mixed. */
	skipFadeMs: number;
	/**
	 * Whether the fades above came from this guild rather than the global
	 * setting.
	 *
	 * A guild that has been adjusted keeps its own values when the global
	 * default changes, the same way a guild's volume is not reset by an edit
	 * to VOLUME_MODIFIER. Without this, saving the settings page would quietly
	 * undo every live adjustment.
	 */
	fadesOverridden: boolean;

	constructor(
		guildId: string,
		channel: Channel | null = null,
		options?: CreateAudioPlayerOptions,
		queueId = 1,
		helper: CustomAudioPlayer["helper"] = null,
	) {
		super(options);
		this.guildId = guildId;
		this.helper = helper;
		this.queueId = queueId;
		this.gapMs = 0;
		this.wait = null;
		this.skipping = false;
		this.closed = false;
		this.generation = 0;
		this.mainVolume = 100;
		this.nativePlayback = nativeVoiceActive() ? new NativePlayback() : null;

		const fades = fadeSettings(guildId);
		this.crossfadeMs = fades.crossfadeMs;
		this.skipFadeMs = fades.skipFadeMs;
		this.fadesOverridden = false;

		this.volume = 1;
		this.isMuting = false;
		this.speed = 1;

		this.isPlaying = false;
		this.nowPlaying = null;

		this.queue = [];
		this.radioQueue = [];
		this.radioRemoved = new Set();
		this.history = [];

		this.startTime = 0;

		this.startFrom = 0;
		this.isPaused = false;

		this.pauseCounter = 0;

		this.pauseTimestamp = 0;
		this.playCounter = 0;

		this.idleSince = null;
		this.aloneSince = null;
		this.songSegmentsTimeoutArray = [];
		this.channel = channel;
		this.activeSkipMessage = null;
		this.skipMessageFor = null;
		this.currentLanguage = Language.English;
		this.customSetting = this.startingChoices();
	}

	/**
	 * Set on a helper's player: the helper bot that plays it, in another
	 * channel of the same server as the main bot (lib/fleet/).
	 */
	readonly helper: { botId: string; userId: string } | null;

	/**
	 * Its name in the voice bridge: the guild for the main bot, and
	 * `<guild>/<helper>` for a helper (lib/voice/native.ts `helperKey`).
	 */
	get voiceKey() {
		return this.helper ? `${this.guildId}/${this.helper.botId}` : this.guildId;
	}

	/** This queue's name in the sidecar. */
	get sidecarQueue() {
		return String(this.queueId);
	}

	setChannel(channel?: Channel | null) {
		this.channel = channel ?? null;
	}

	mute() {
		this.isMuting = true;
		this.applyGain(0);
	}

	unmute() {
		this.isMuting = false;
		this.setVolume(this.volume);
	}

	/**
	 * Send a gain to whichever backend is playing.
	 *
	 * The sidecar keeps a passthrough path at gain 1.0 where no codec runs at
	 * all, so this is the one place that decides between the two.
	 */
	private applyGain(gain: number) {
		if (!this.nativePlayback) return this.nowPlaying?.volume?.setVolume(gain);
		// Queue 1's volume is the whole guild's, as it was before there were
		// other queues; theirs is their own, under it.
		if (this.queueId === 1) return nativeSetVolume(this.voiceKey, gain);
		nativeSetQueueVolume(this.voiceKey, this.sidecarQueue, gain);
	}

	/** What the backend is given for a volume: the configured boost applies once, on the guild's. */
	private gainFor(volume: number) {
		if (this.isMuting) return 0;
		return this.queueId === 1 ? volume * (serverValue(this.guildId, "volumeModifier") ?? 1) : volume;
	}

	/** Queue 1's own level within the guild's sound, in percent. */
	setMainVolume(volume: number) {
		this.mainVolume = volume;
		if (this.nativePlayback)
			nativeSetQueueVolume(this.voiceKey, this.sidecarQueue, gainFromPercent(volume));
	}

	resetAll() {
		this.speed = 1;
		if (this.nativePlayback) this.nativePlayback.speed = 1;
		this.hardStop();
		this.volume = 1;
		this.reset();
	}

	/**
	 * End playback outright, rather than moving to the next track.
	 *
	 * `stop()` means "this track is over" — the sidecar takes that as a skip
	 * and slides into whatever was armed for the seam, which is right for a
	 * skip and wrong for a stop.
	 */
	private hardStop({ keepMix = false } = {}) {
		const wasLoading = this.loading !== null;
		this.dropLoading();
		this.stall.reset();
		if (!this.nativePlayback) return this.stop() || wasLoading;
		const wasPlaying = this.isPlaying || wasLoading;
		this.nativePlayback.armed = null;
		this.nativePlayback.promoted = null;
		this.wait = null;
		nativeStop(this.voiceKey, this.sidecarQueue);
		// Stopping queue 1 outright stops the bot: its other queues go too.
		if (!keepMix && this.queueId === 1) dropExtraQueues(this.voiceKey);
		return wasPlaying;
	}

	reset() {
		this.generation++;
		if (this.queueId === 1) clearRadioPicks(this.voiceKey);
		this.pauseCounter = 0;
		this.pauseTimestamp = 0;

		this.queue = [];
		this.radioQueue = [];
		this.radioRemoved.clear();
		this.history = [];

		this.isPlaying = false;
		this.isPaused = false;
		this.nowPlaying = null;
		this.dropLoading();
		this.stall.reset();

		this.customSetting = this.startingChoices();

		this.startTime = 0;
		this.startFrom = 0;
		this.wait = null;
		this.skipping = false;
		this.nativePlayback?.clear();
	}

	/**
	 * Drop this queue, one past the first: silence it and forget everything
	 * on it. `send` is left off when the sidecar's session is already gone.
	 */
	close({ send = true } = {}) {
		this.closed = true;
		this.clearSongTimeouts();
		this.reset();
		if (send && this.nativePlayback) nativeRemoveQueue(this.voiceKey, this.sidecarQueue);
	}

	/** Stop and clear the queue. On queue 1, every other queue goes too, unless `keepMix`. */
	cleanStop({ keepMix = false } = {}) {
		if (this.hardStop({ keepMix })) {
			this.reset();
			return true;
		}
		return false;
	}

	/**
	 * Stop because the queue ran out, rather than because someone asked.
	 *
	 * Deliberately narrower than `cleanStop`: it ends playback and clears the
	 * sidecar's slots, but leaves the queue, the history and `customSetting`
	 * alone. Those outlive a track ending — the history is what radio mode
	 * excludes from its suggestions, and wiping `customSetting` would silently
	 * turn off the loop or radio the listener had switched on.
	 *
	 * The end-of-queue path used to call `cleanStop` here and get away with it
	 * only by accident: it zeroed `isPlaying` first, so `hardStop`'s
	 * `wasPlaying` came back false and the reset never ran.
	 */
	endPlayback() {
		// The other queues play on without this one.
		this.hardStop({ keepMix: true });
		this.resetPlaying();
		this.isPaused = false;
		// Ran dry: the next song starts a new session, with its starter's choices
		if (!this.upNext) this.startedFor = null;
	}

	/**
	 * What a session starts with, from the server's starting choices
	 * (lib/serverSettingPlan.ts). Only what is switched on is written, so a
	 * server that chose nothing starts exactly as it always did.
	 */
	private startingChoices(): Partial<AudioPlayerSetting> {
		const choices: Partial<AudioPlayerSetting> = {};
		// Starting choices are for the session, which is queue 1; extra queues start plain.
		this.loopFromStart = false;
		this.startedFor = null;
		this.beforeStart = null;
		if (this.queueId !== 1) return choices;
		if (serverValue(this.guildId, "autoSkip")) choices.autoSkipSegment = true;
		// 24/7 mode keeps the radio going, so it starts on there; for a helper,
		// only in a 24/7 channel.
		if (
			serverValue(this.guildId, "radio") ||
			(this.helper ? keeps247Channel(this) : serverValue(this.guildId, "alwaysOn"))
		) {
			choices.autoSuggest = true;
		}
		// Loop repeats a song, and there is none yet: it goes on with the first.
		this.loopFromStart = serverValue(this.guildId, "loop") === true;
		return choices;
	}

	/**
	 * A member is starting this session with a song: their own start choices
	 * (the dashboard's Settings tab) go on top of the server's, unless a web
	 * admin locked the server's. Once per session, on queue 1, and only before
	 * anything has played, so joining someone else's session changes nothing.
	 */
	startedBy(userId: string) {
		if (this.queueId !== 1 || this.startedFor !== null || this.nowPlaying || this.wait || this.queue.length) return;
		this.startedFor = userId;
		const before: NonNullable<typeof this.beforeStart> = { setting: [] };
		this.beforeStart = before;
		const write = (key: keyof AudioPlayerSetting, value: boolean) => {
			before.setting.push({ key, before: this.customSetting[key], wrote: value });
			this.customSetting[key] = value;
		};
		const start = personalStart(userSetting(userId), (key) => serverLocked(this.guildId, key));
		if (start.radio !== undefined) write("autoSuggest", start.radio);
		if (start.autoSkip !== undefined) write("autoSkipSegment", start.autoSkip);
		if (start.loop !== undefined) {
			// Loop repeats a song, and there is none yet: it goes on with the first.
			before.loopFromStart = { before: this.loopFromStart, wrote: start.loop };
			this.loopFromStart = start.loop;
			if (!start.loop) write("looping", false);
		}
	}

	/**
	 * The starter's /play found nothing after {@link startedBy}: forget whose
	 * session this was, if nothing ever started, so the next /play starts it
	 * afresh. The starter's choices are undone too, back to what was there
	 * before (not to the server's starting choices: a loop or radio switched
	 * on in a session that ran dry outlives it, see {@link endPlayback}).
	 *
	 * Only the starter's own failure counts: another member's failed /play
	 * while the starter's search runs leaves the session theirs. And only what
	 * {@link startedBy} wrote, and still holds what it wrote, is put back, so
	 * a /loop or /radio during the search stays.
	 */
	startFailed(userId: string) {
		if (this.startedFor !== userId || this.nowPlaying || this.queue.length) return;
		this.startedFor = null;
		const before = this.beforeStart;
		this.beforeStart = null;
		if (!before) return;
		for (const { key, before: was, wrote } of before.setting) {
			if (this.customSetting[key] !== wrote) continue;
			if (was === undefined) delete this.customSetting[key];
			else this.customSetting[key] = was;
		}
		if (before.loopFromStart && this.loopFromStart === before.loopFromStart.wrote) {
			this.loopFromStart = before.loopFromStart.before;
		}
	}

	toggleLoop(): boolean {
		if (this.customSetting.looping) {
			this.disableLoop();
			return false;
		} else {
			this.enableLoop();
			return true;
		}
	}

	enableLoop() {
		this.customSetting.looping = true;
		const lastItem = this.queue.at(-1);
		if (
			this.nowPlaying &&
			(!lastItem ||
				(lastItem.url !== this.nowPlaying.url && !lastItem.repeating))
		) {
			this.addToQueue(this.nowPlaying.url, true);
		}
	}
	disableLoop() {
		this.customSetting.looping = false;
		// An early "loop off" wins over the server's starting loop.
		this.loopFromStart = false;
		for (let i = 0; i < this.queue.length; i++) {
			if (this.queue[i].repeating) {
				this.queue.splice(i, 1);
				i--;
			}
		}
	}

	/** Whether a song plays or is being got ready to: one added now has to wait its turn. */
	get busy() {
		return this.isPlaying || this.loading !== null;
	}

	/**
	 * Get a song ready to play next, known as loading until it is. A song
	 * added meanwhile waits in the queue rather than starting beside it.
	 *
	 * Throws `LoadDropped` when the song is no longer wanted by the time it is
	 * ready. When it could not be had (null, or the error thrown) and nothing
	 * plays, the queue moves on by itself to a song added meanwhile.
	 */
	async load(item: ToLoad, { force = false, told = false } = {}): Promise<Resource | null> {
		this.putBackLoading();
		// Not a streak of failures any more once somebody comes back to it later
		if (Date.now() - this.failedAt > FAILURES_FORGOTTEN_MS) this.failures = 0;
		const { url, seek } = item;
		const { promise: dropped, reject } = Promise.withResolvers<never>();
		const mine: Loading = {
			item,
			url,
			since: Date.now(),
			title: item.title ?? cachedVideoDetails(url)?.title ?? null,
			told,
			dropped: null,
			drop: (queued) => {
				mine.dropped = new LoadDropped(queued);
				reject(mine.dropped);
			},
		};
		this.loading = mine;
		const getting = createResource(url, seek, force);
		let resource: Resource | null = null;
		try {
			resource = await Promise.race([getting, dropped]);
			// Dropped in the very moment it was ready
			if (mine.dropped) throw mine.dropped;
			if (resource && item.resumed) resource.resumed = true;
			return resource;
		} catch (error) {
			if (!mine.dropped) throw error;
			// Opened for nothing, once it is
			void getting.then((late) => late?.stream?.stream.destroy(), () => {});
			throw mine.dropped;
		} finally {
			if (this.loading === mine) {
				this.loading = null;
				if (!resource) {
					this.failures++;
					this.failedAt = Date.now();
					if (!this.isPlaying) this.goOnAfterFailure(url);
				}
			}
		}
	}

	/** Songs in a row that could not be loaded, and when the last one was. */
	private failures = 0;
	private failedAt = 0;

	/**
	 * A song could not be loaded: the next one is due, unless several in a row
	 * failed or it is the same one again. Then YouTube or the network is most
	 * likely down, and going on would only use up the queue.
	 */
	goOnAfterFailure(url: string) {
		const next = this.upNext;
		const goOn = next && next.url !== url && this.failures < MAX_FAILURES;
		this.wait = goOn ? { from: Date.now(), after: "skip" } : null;
	}

	/** The song being loaded is not wanted any more; `queued` when it is back in the queue. */
	private dropLoading(queued = false) {
		const { loading } = this;
		this.loading = null;
		loading?.drop(queued);
	}

	/** Another song goes first: the one loading waits at the head of the queue it came from. */
	private putBackLoading() {
		const { loading } = this;
		if (!loading) return;
		const { item } = loading;
		if (item.fromRadio) this.radioQueue.unshift(item.fromRadio);
		// On repeat, its next turn is at the back of the queue already
		else this.queue.unshift({ ...item, repeating: false });
		this.dropLoading(true);
	}

	/** The song that is heard now. While the next one loads, the last one only still looks like it. */
	get heardNow() {
		return this.isPlaying && !this.loading ? this.nowPlaying : null;
	}

	/**
	 * The song being loaded, once it has taken long enough to show. Not one
	 * the sidecar plays already, which only its details are looked up for.
	 */
	shownLoading(now = Date.now()): LoadingData | null {
		const { loading } = this;
		if (!loading || now - loading.since < SHOW_LOADING_MS) return null;
		const id = getYouTubeVideoId(loading.url);
		if (id && this.nativePlayback?.promoted?.trackId === id) return null;
		return {
			url: loading.url,
			title: loading.title ?? cachedVideoDetails(loading.url)?.title ?? null,
			since: loading.since,
			stage: id ? nativeFetchStage(id) : null,
		};
	}

	/** Whether the radio is on here. Only queue 1 has one. */
	get radioOn() {
		return this.queueId === 1 && this.customSetting.autoSuggest === true;
	}

	/**
	 * The song that plays next: the queue's first or, only once the queue is
	 * empty, the radio's. The radio plays to nobody, so there is none from it
	 * while the channel is empty.
	 */
	get upNext(): QueueItem | undefined {
		if (this.queue.length) return this.queue[0];
		const pick = this.radioQueue[0];
		return pick && this.radioOn && listenersOf(this).length ? pick : undefined;
	}

	/** Leave a song out of the radio's list: it was queued, or is playing. */
	private dropRadioPick(url: string) {
		if (!this.radioQueue.length) return;
		const id = getYouTubeVideoId(url);
		this.radioQueue = this.radioQueue.filter((pick) => pick.url !== url && (!id || getYouTubeVideoId(pick.url) !== id));
	}

	/** Take a song off the radio's list for good: it is not picked again this session. */
	removeRadioPick(url: string) {
		const before = this.radioQueue.length;
		this.dropRadioPick(url);
		if (this.radioQueue.length === before) return false;
		this.radioRemoved.add(url);
		reviewAhead(this);
		return true;
	}

	/** Stop waiting out a gap once no song is left to follow it. */
	settleWait() {
		if (!this.upNext) this.wait = null;
	}

	/** Have the radio's first song downloaded, once it is what plays next. */
	prefetchRadio() {
		if (!setting.USE_YOUTUBE_DL || !this.isPlaying || this.queue.length) return;
		const next = this.upNext;
		if (next) void prefetch(next.url, false, true);
	}

	/**
	 * Take the song that plays next: the head of the queue, re-appending it if
	 * it repeats, or the radio's when the queue is empty.
	 */
	shiftQueue(): ToLoad & QueueItem | null {
		if (!this.queue.length) {
			const pick = this.upNext && this.radioQueue[0];
			if (!pick) return null;
			this.radioQueue.shift();
			markRadioPick(this.voiceKey, pick.url);
			return { ...pick, fromRadio: pick };
		}
		const item = this.queue.shift();
		if (!item) return null;
		if (item.repeating) {
			// The repeat starts from the top; only this play resumes
			const { seek: _seek, ...again } = item;
			this.queue.push(again);
		}
		return item;
	}

	getNextQueueItem() {
		return this.shiftQueue()?.url ?? null;
	}

	/**
	 * Cut a track in over whatever is playing.
	 *
	 * The interrupted track goes back to the head of the queue with its
	 * position, so it resumes once this one ends. A livestream has no position
	 * worth returning to, and is dropped instead.
	 *
	 * Replacing the resource directly is the same move a seek that cannot be
	 * done in place makes: on @discordjs/voice the old resource is swapped out
	 * without an idle state, and the sidecar treats a `play` as replacing its
	 * active slot, so neither path advances the queue for the track cut off.
	 */
	interruptWith(resource: Resource) {
		const current = this.heardNow;
		const position = this.getCurrentSongPosition();
		const resumed = !!(
			current &&
			position !== null &&
			current.details.durationInSec > 0
		);
		if (resumed && current && position !== null) {
			this.queue.unshift({
				url: current.url,
				repeating: false,
				seek: Math.floor(position / 1000),
				resumed: true,
			});
		}
		// A cut-in is meant to be heard, and is: both backends end a queue's
		// pause when a new track starts on it.
		this.playResource(resource);
		return resumed;
	}

	/** Why the last track handed to playResource was not started, as shown to people. */
	lastRefusal: string | null = null;
	/** Radio picks refused, and logged, since the last track started (by URL). */
	private radioRefusalNoted = new Set<string>();

	/**
	 * Start a track on this queue. A song banned here (lib/songBan.ts), one AI
	 * review already refused (lib/aiReview.ts), or one over a play limit
	 * (lib/playLimit.ts) is not started: the queue moves on as it does after
	 * a track that failed to load, and the channel is told why unless
	 * `announce` is false. Returns whether it started.
	 */
	playResource(resource: Resource, replay = false, announce = true): boolean {
		// Another song was on its way: this one was faster, or cut in
		this.putBackLoading();
		const song = reviewSongOf(resource);
		const place = { guildId: this.guildId, channelId: voiceChannelOf(this) };
		const banned = songBanFor(this.guildId, songFacts(resource.url, resource.title, song.videoId));
		const refused = banned ? null : cachedVerdict(this.guildId, song);
		// Going back within the same song (a seek), or the rest of one a cut-in
		// interrupted, is not another play
		const again = replay || !!resource.resumed;
		const limited = banned || refused?.allow === false || again ? null : limitHit(place, song);
		// The server's own limits on length and on age-restricted songs
		const aiNo = refused?.allow === false;
		const long = !banned && !aiNo && !limited && !again && tooLongHere(this.guildId, resource.details?.durationInSec);
		const adult =
			!banned && !aiNo && !limited && !long && !again &&
			resource.details?.ageRestricted === true &&
			serverValue(this.guildId, "blockAgeRestricted") === true;
		// A radio pick refused again before anything played (24/7 mode retries
		// every few minutes): each song is logged and announced once a streak,
		// not each try; a different refused song is still logged
		const radioPick = isRadioPick(this.voiceKey, resource.url);
		const repeat = radioPick && this.radioRefusalNoted.has(resource.url);
		if (repeat) announce = false;
		const notice = banned
			? announceBanned(this, resource.title, banned, announce)
			: refused?.allow === false
				? announceRefused(this, resource.title, refused, announce)
				: limited
					? announceLimited(this, resource.title, limited, announce)
					: long
						? announceModerated(this, resource.title, "too_long", announce)
						: adult
							? announceModerated(this, resource.title, "age_restricted", announce)
							: null;
		this.lastRefusal = notice;
		if (notice) {
			const why = banned
				? "song_banned"
				: refused?.allow === false
					? refusalEntry(refused).kind
					: limited
						? "play_limited"
						: long
							? "too_long"
							: "age_restricted";
			if (radioPick) this.radioRefusalNoted.add(resource.url);
			if (!repeat) modLog(this.guildId, why, {
				title: resource.title,
				url: resource.url,
				...(banned
					? { scope: banned.scope, ...(banned.ban.kind === "name" ? { detail: banned.ban.value } : {}) }
					: refused?.allow === false
						? refusalEntry(refused).fields
						: {}),
			});
			if (!repeat) log.info(`Not playing "${resource.title}" (${resource.videoId ?? resource.url}): ${why.replaceAll("_", " ")}`, { guild: this.guildId });
			// Opened for nothing: let the download and decode behind it go
			resource.stream?.stream.destroy();
			this.endPlayback();
			if (this.upNext) this.wait = { from: Date.now(), after: "skip" };
			return false;
		}
		if (
			(this.nowPlaying && this.nowPlaying.url !== resource.url) ||
			!this.nowPlaying
		)
			this.playCounter++;
		this.radioRefusalNoted.clear();
		this.failures = 0;
		resource.radio ||= radioPick;
		this.nowPlaying = resource;
		this.isPlaying = true;
		this.isPaused = false;
		this.wait = null;

		this.pauseCounter = 0;
		this.startFrom = resource.startFrom ?? 0;
		this.updateStartTime();
		if (!replay) {
			this.history.push(resource.url);
			noteTrackStart(this, resource);
			if (resource.videoId) {
				void learnPlaying({
					id: resource.videoId,
					title: resource.title,
					channel: resource.channel?.name,
					durationInSec: resource.details?.durationInSec,
				});
			}
			const lane = this.queueId === 1 ? "" : ` on queue ${this.queueId}`;
			log.info(`${resource.resumed ? "Resumed" : "Playing"} "${resource.title}" (${resource.videoId ?? resource.url})${lane}`, { guild: this.guildId });
			// Radio mode: find what follows the queue now, while this plays,
			// rather than in silence once it ends
			this.dropRadioPick(resource.url);
			void topUpRadio(this);
		}

		if (this.nativePlayback) {
			this.startNative(this.nativePlayback, resource);
		} else if (resource.resource) {
			this.play(resource.resource);
		}
		this.applyGain(this.gainFor(this.volume));
		if (this.loopFromStart) {
			this.loopFromStart = false;
			this.enableLoop();
		}

		this.clearSongTimeouts();
		this.updateSongTimeouts();
		if (!replay) {
			// Reviewed while it plays, never before: nothing waits on the model
			reviewAfterStart(this, resource);
			const next = this.upNext;
			if (next) {
				// Adding songs only fetches the first few of a list, and none while
				// nothing plays. Asking now hides a wait of seconds at the change.
				if (readSetting().USE_YOUTUBE_DL) prefetch(next.url, false, true).catch(() => {});
				void reviewSongOfUrl(next.url).then((nextSong) => nextSong && prejudgeTopics(this.guildId, nextSong));
			}
		}
		if (!again) {
			countPlay(place, song, (hit) => {
				// A topic judged late: this play is one too many
				if (this.heardNow !== resource) return;
				modLog(this.guildId, "play_limited", { title: resource.title, url: resource.url });
				announceLimited(this, resource.title, hit);
				this.stop();
			});
		}
		return true;
	}

	/**
	 * Hand a track to the sidecar, unless it is already the one playing.
	 *
	 * When a track was armed as "next", the sidecar promoted it the moment the
	 * previous one ended, or the moment a crossfade into it began — that is
	 * what makes the seam gapless. The queue then
	 * advances here as it always does, and sending a `play` for the track
	 * already playing would restart it and undo the crossfade that just ran.
	 */
	private startNative(playback: NativePlayback, resource: Resource) {
		const trackId = resource.videoId;
		const startMs = Math.max(0, Math.round(resource.startFrom ?? 0));
		playback.anchorAt(startMs, Date.now());
		this.stall.reset();
		if (!trackId) {
			log.error(`Cannot play ${resource.url}: it has no video id`, { guild: this.guildId });
			return;
		}
		// Re-sent per track rather than only on join, so a reconnect, a sidecar
		// restart, or a player created after the connection came up all end up
		// with this guild's fades rather than the sidecar's defaults.
		this.pushFades();
		nativePushNormalize(this.voiceKey);
		nativeSetSpeed(this.voiceKey, this.sidecarQueue, this.speed);
		const promoted = playback.takePromotion();
		if (shouldSendPlay(promoted, trackId, startMs, Date.now())) {
			playback.armed = null;
			nativePlay(this.voiceKey, this.sidecarQueue, trackId, startMs);
		}
		armNext(this);
	}

	setVolume(volume: number) {
		this.volume = volume;
		// A queue past the first may be set before it plays anything: its
		// level is its own, and the sidecar keeps it for the next track.
		const idleQueue = this.queueId !== 1 && this.nativePlayback;
		if ((idleQueue || (this.isPlaying && this.nowPlaying)) && !this.isMuting) {
			this.applyGain(this.gainFor(volume));
		}
	}

	/**
	 * Set how fast this queue plays, 0 to 10 on a 0.01 step, pitch kept.
	 * 0 holds the track where it is and plays nothing.
	 *
	 * Kept across songs, like the volume. False without the sidecar, which is
	 * the only backend that can stretch audio.
	 */
	setSpeed(speed: number) {
		if (!this.nativePlayback) return false;
		const next = clampSpeed(speed);
		// What has played so far was at the old speed: pin it before the new
		// one starts counting, for the clock here and the dashboard's alike.
		const position = this.getCurrentSongPosition();
		if (position !== null) {
			this.nativePlayback.anchorAt(position, Date.now());
			this.pinClock(position);
		}
		this.speed = next;
		this.nativePlayback.speed = next;
		nativeSetSpeed(this.voiceKey, this.sidecarQueue, next);
		// Segments come sooner or later on the clock now
		this.clearSongTimeouts();
		this.updateSongTimeouts();
		return true;
	}

	/** Count the song's clock, here and on the dashboard, from `position` as of now. */
	private pinClock(position: number) {
		this.startFrom = position;
		this.pauseCounter = 0;
		this.startTime = Date.now();
		if (this.isPaused) this.pauseTimestamp = this.startTime;
	}

	/** The playing song ran out of audio before its end: its clock stands still until more comes. */
	starved() {
		if (!this.isPlaying || this.isPaused || this.loading) return;
		const position = this.getCurrentSongPosition();
		if (!this.stall.starved(Date.now())) return;
		if (position === null) return;
		this.nativePlayback?.anchorAt(position, Date.now());
		this.pinClock(position);
		this.clearSongTimeouts();
	}

	/** Where the playing song really is, heard about once a second. */
	reportPosition(positionMs: number) {
		const now = Date.now();
		this.nativePlayback?.anchorAt(positionMs, now);
		// Between songs the reports are about one or the other
		if (!this.isPlaying || this.loading) return;
		const change = this.stall.report(positionMs, now, this.isPaused || this.speed <= 0);
		if (!change) return;
		this.pinClock(positionMs);
		// Segments come later on the clock now, by as long as this took
		this.clearSongTimeouts();
		if (change === "moving") this.updateSongTimeouts();
	}

	/**
	 * Whether a song said to be over was cut off: it was waiting for its
	 * download, well before its end. The sidecar reads one file, and a
	 * download that starts over another way writes a new one.
	 */
	cutOff() {
		const { stall, nowPlaying } = this;
		if (stall.since === null || stall.recovering || stall.tries >= MAX_TRIES || this.skipping) return false;
		const left = (nowPlaying?.details.durationInSec ?? 0) * 1000 - (this.getCurrentSongPosition() ?? 0);
		return left > CUT_OFF_MS;
	}

	/**
	 * Start the playing song again where it stands, for one whose download
	 * died under it. Only with the sidecar.
	 */
	playAgainFromHere() {
		const { nativePlayback: playback, nowPlaying } = this;
		if (!playback || !this.isPlaying || this.isPaused || !nowPlaying?.videoId) return;
		const position = Math.max(0, Math.round(this.getCurrentSongPosition() ?? 0));
		this.stall.retried(position, Date.now());
		// A play empties the slot after it as well
		playback.armed = null;
		nativePlay(this.voiceKey, this.sidecarQueue, nowPlaying.videoId, position);
		armNext(this);
	}

	/**
	 * Adjust this guild's fades, live.
	 *
	 * Either half can be left out, so a dashboard slider can move one without
	 * having to know the other. Takes effect on the track already playing:
	 * the sidecar reads the values at the seam, not when the track started.
	 */
	setFades(change: Partial<Fades>) {
		const next = nextFades(
			{ crossfadeMs: this.crossfadeMs, skipFadeMs: this.skipFadeMs },
			change,
		);
		this.crossfadeMs = next.crossfadeMs;
		this.skipFadeMs = next.skipFadeMs;
		this.fadesOverridden = true;
		this.pushFades();
	}

	/**
	 * Reset to the global default, unless this guild has its own values.
	 *
	 * Called when the settings page is saved: an untouched guild should follow
	 * the new default, an adjusted one should keep what it was given.
	 */
	syncFadesWithSetting() {
		const next = syncedFades(
			{ crossfadeMs: this.crossfadeMs, skipFadeMs: this.skipFadeMs },
			this.fadesOverridden,
			fadeSettings(this.guildId),
		);
		if (!next) return;
		this.crossfadeMs = next.crossfadeMs;
		this.skipFadeMs = next.skipFadeMs;
		this.pushFades();
	}

	/** Send the current fades to the sidecar, if it is the one playing. */
	pushFades() {
		if (!this.nativePlayback) return;
		nativeSetFades(this.voiceKey, this.sidecarQueue, this.crossfadeMs, this.skipFadeMs);
	}

	/**
	 * Move playback within the current song without rebuilding the resource.
	 *
	 * Returns false when the playing stream cannot be seeked in place (the
	 * ffmpeg fallback path), leaving the caller to recreate the resource.
	 */
	seekTo(seconds: number) {
		if (!this.nowPlaying || !this.isPlaying) return false;
		if (this.nativePlayback) {
			// The sidecar plays from an indexed cache file, or from a stream it
			// keeps whole while the track is loaded, so every track it can play
			// at all, it can seek in — ahead of the download too, by waiting.
			this.stall.moved();
			nativeSeek(this.voiceKey, this.sidecarQueue, seconds * 1000, this.nowPlaying.videoId ?? null);
			this.nativePlayback.anchorAt(seconds * 1000, Date.now());
		} else {
			const stream = this.nowPlaying.volume;
			if (!isSeekable(stream)) return false;
			stream.relocate(seconds * 1000);
		}
		this.startFrom = seconds * 1000;
		this.pauseCounter = 0;
		this.updateStartTime();
		// Seeking while paused: the pause now counts from here. Left at when
		// the pause began, the clock (here and on the dashboard) read before
		// the new spot, and the resume added the time before the seek too.
		if (this.isPaused) this.pauseTimestamp = this.startTime;
		this.clearSongTimeouts();
		this.updateSongTimeouts();
		return true;
	}

	/** How far the playing song is fetched: see `SongDataPacket.fetchedMs`. */
	get fetchedMs(): number | null {
		const { heardNow: song, nativePlayback } = this;
		// A livestream has no places to jump to
		if (!song?.details.durationInSec) return null;
		if (nativePlayback) {
			const { fetched } = nativePlayback;
			return fetched && fetched.trackId === song.videoId ? fetched.ms : null;
		}
		return isSeekable(song.volume) ? song.volume.fetchedMs : null;
	}

	/** Whether the playing song is fetched as far as this, so that it can be jumped to. */
	canReach(seconds: number) {
		const { fetchedMs } = this;
		return fetchedMs === null || seconds * 1000 < fetchedMs;
	}

	updateStartTime() {
		this.startTime = Date.now();
	}

	resetPlaying() {
		this.isPlaying = false;
		this.nowPlaying = null;
	}

	getData(): SongDataPacket {
		const loading = this.shownLoading();
		const stalledSince = this.isPlaying ? this.stall.shown(Date.now()) : null;
		return {
			loading,
			stalled: !loading && stalledSince !== null ? { since: stalledSince } : null,
			fetchedMs: this.fetchedMs,
			song:
				!loading && this.isPlaying && this.nowPlaying
					? {
							link: this.nowPlaying.url,
							channel: this.nowPlaying.channel.url,
							duration: this.nowPlaying.details.durationInSec,
							title: this.nowPlaying.details.title,
							thumbnails: this.nowPlaying.details.thumbnails.map(
								(v) => v.url,
							),
							startTime: this.startTime,
							startFrom: this.startFrom,
						}
					: null,
			queue: this.queue,
			radioQueue: this.radioOn ? this.radioQueue : [],
			history: this.history,
			volume: this.volume,
			isPlaying: this.isPlaying,
			isMuting: this.isMuting,
			paused: this.isPaused,
			pausedInMs: this.pauseCounter,
			pausedTimestamp: this.pauseTimestamp,
			useYoutubeDl: setting.USE_YOUTUBE_DL,
			// Always: only dashboards from before this was no longer a setting ask
			canSeek: true,
			crossfadeMs: this.crossfadeMs,
			skipFadeMs: this.skipFadeMs,
			canCrossfade: this.native,
			speed: this.speed,
			canSpeed: this.native,
			loop: this.customSetting.looping ?? false,
			autoSuggest: this.customSetting.autoSuggest ?? false,
			autoSkip: this.customSetting.autoSkipSegment ?? false,
			skipToTimestamp: this.currentSegment()?.segment[1] ?? null,
			nonMusic: this.heardNow?.segments?.map(({ segment }) => segment) ?? [],
			canMix: this.native,
			mix: this.mixData(),
			gapMs: this.gapMs,
			queues: [this.laneData(), ...extraQueues(this.voiceKey).map((queue) => queue.laneData())],
		};
	}

	/** The guild's other queues, as the dashboard's mix lanes. */
	private mixData(): SongDataPacket["mix"] {
		return {
			mainVolume: this.mainVolume / 100,
			maxTracks: MAX_QUEUES - 1,
			tracks: extraQueues(this.voiceKey).map((queue) => queue.laneData()),
		};
	}

	/** This queue as one lane of the mix. */
	private laneData(): QueueLane {
		const now = this.nowPlaying;
		const loading = this.shownLoading();
		const lengthOf = (url: string) => (cachedVideoDetails(url)?.durationInSec ?? 0) * 1000 || null;
		const song = (item: QueueItem): MixSongData => ({
			title: item.title ?? null,
			url: item.url,
			durationMs: item.durationMs ?? null,
			gapBeforeMs: item.gapBeforeMs ?? null,
		});
		return {
			id: this.sidecarQueue,
			// Queue 1's `volume` is the bot's; its own level is `mainVolume`
			volume: this.queueId === 1 ? this.mainVolume / 100 : this.volume,
			speed: this.speed,
			paused: this.isPaused,
			gapMs: this.gapMs,
			loop: this.customSetting.looping ?? false,
			stalled: !loading && this.isPlaying && this.stall.shown(Date.now()) !== null,
			playing:
				!loading && this.isPlaying && now
					? {
							title: now.title,
							url: now.url,
							durationMs: now.details.durationInSec * 1000 || null,
							gapBeforeMs: null,
							positionMs: this.getCurrentSongPosition() ?? 0,
						}
					: null,
			loading: loading && { title: loading.title, url: loading.url, durationMs: lengthOf(loading.url), gapBeforeMs: null },
			// A looping queue keeps its playing song at the back as well; the
			// lane shows it once, where it is playing.
			queue: this.queue.map(song),
			dueInMs: this.dueInMs(),
		};
	}

	/** How long until the next song, while a gap or lead-in is being waited out. */
	dueInMs() {
		return dueIn(
			this.wait,
			this.gapMs,
			this.upNext,
			Date.now(),
			this.isPaused ? this.pauseTimestamp : null,
		);
	}

	/**
	 * Whether this queue's next song is due: it is waiting, not paused, and
	 * its gap has run out.
	 */
	isDue(now: number) {
		if (this.isPaused || this.busy || this.closed) return false;
		const left = dueIn(this.wait, this.gapMs, this.upNext, now, null);
		return left !== null && left <= 0;
	}

	/**
	 * A song was put at `index` on a silent queue: wait for it, counting from
	 * now, which is where the dashboard measures its lead-in from.
	 */
	placed(index: number) {
		if (this.busy) return;
		if (index === 0 || !this.wait) {
			this.wait = { from: this.isPaused ? this.pauseTimestamp : Date.now(), after: "silence" };
		}
	}

	pause() {
		if (this.isPaused) return false;
		// Read before the flag flips: once paused, the position is frozen at
		// the anchor, and everything since the last report would be lost.
		const position = this.nativePlayback ? this.getCurrentSongPosition() : null;
		this.isPaused = true;
		this.pauseTimestamp = Date.now();
		if (this.nativePlayback) {
			// No report arrives while paused, so the wall clock must stop
			// contributing to the position too.
			this.nativePlayback.anchorAt(position ?? 0, Date.now());
			nativePause(this.voiceKey, this.sidecarQueue);
		} else {
			super.pause();
		}
		this.updateSongTimeouts();
		return this.isPaused;
	}
	unpause() {
		const wasPaused = this.isPaused;
		if (wasPaused) {
			const paused = Date.now() - this.pauseTimestamp;
			this.pauseCounter += paused;
			this.isPaused = false;
			// A gap stops counting down while paused, like the song does.
			if (this.wait) this.wait.from += paused;
			// Time starts counting again from now, not from the last report,
			// which arrived before the pause.
			this.nativePlayback?.resumeAt(Date.now());
			this.updateSongTimeouts();
		}
		if (this.nativePlayback) {
			nativeResume(this.voiceKey, this.sidecarQueue);
			// The callers announce success from this, so it has to mean "was
			// paused and is not any more" rather than "the message was sent".
			return wasPaused;
		}
		return super.unpause();
	}

	/**
	 * End the current track, moving on to whatever is queued.
	 *
	 * In native mode the sidecar owns playback, so this asks it to stop and the
	 * queue advances when it reports the track finished — the same order the
	 * discord.js player produces, where `stop()` leads to an idle state and the
	 * handler for that plays the next song.
	 */
	stop(force?: boolean) {
		if (this.loading) {
			// Nothing plays yet: the song on its way is dropped, and the next one is due
			this.endPlayback();
			if (this.upNext) this.wait = { from: Date.now(), after: "skip" };
			return true;
		}
		if (!this.nativePlayback) return super.stop(force);
		if (!this.isPlaying) return false;
		this.skipping = true;
		nativeSkip(this.voiceKey, this.sidecarQueue);
		return true;
	}

	/** Leave a song that no longer comes for the next one. Unlike a skip, that says nothing about the song. */
	leaveSong() {
		if (!this.nativePlayback) return super.stop();
		if (!this.isPlaying) return false;
		nativeSkip(this.voiceKey, this.sidecarQueue);
		return true;
	}

	/**
	 * Run the queue-advance handler.
	 *
	 * The base player emits this itself when a resource runs out. Nothing
	 * drives that state machine in native mode, so the sidecar's `finished`
	 * report stands in for it and both paths continue through the same code.
	 */
	signalIdle() {
		this.emit(AudioPlayerStatus.Idle, this.state, this.state);
	}
	bulkAddToQueue(
		links: string[],
		repeating = false,
		insertIndex?: number,
		maxPrefetch = 5,
		by?: string,
	) {
		for (const link of links) this.dropRadioPick(link);
		if (
			setting.USE_YOUTUBE_DL &&
			(this.queue.length > 0 || this.busy)
		) {
			for (const link of maxPrefetch >= 0
				? links.slice(0, maxPrefetch)
				: links) {
				prefetch(link, false, true);
			}
		}
		const items = links.map((link) => ({
			repeating,
			url: link,
			...(by ? { by } : {}),
		}));
		if (
			insertIndex !== undefined &&
			insertIndex >= 0 &&
			insertIndex <= this.queue.length
		) {
			this.queue.splice(insertIndex, 0, ...items);
		} else {
			this.queue.push(...items);
		}
		reviewAhead(this);
	}

	addToQueue(
		link: string,
		repeating = false,
		insertIndex?: number,
		allowPrefetch = true,
		by?: string,
	) {
		this.dropRadioPick(link);
		if (
			setting.USE_YOUTUBE_DL &&
			(this.queue.length > 0 || this.busy) &&
			allowPrefetch
		) {
			prefetch(link, false, true);
		}
		if (
			insertIndex !== undefined &&
			insertIndex >= 0 &&
			insertIndex <= this.queue.length
		) {
			this.queue.splice(insertIndex, 0, { repeating, url: link, ...(by ? { by } : {}) });
		} else {
			this.queue.push({
				repeating,
				url: link,
				...(by ? { by } : {}),
			});
		}
		reviewAhead(this);
	}
	updateSongTimeouts() {
		const currentPos = this.getCurrentSongPosition();
		// Zero is a position, not the absence of one: a track that just
		// started sits at exactly zero, and treating that as "no position"
		// left every switched-to track with no segment timers at all.
		if (!this.nowPlaying || !this.isPlaying || currentPos === null) return;
		if (this.isPaused || this.speed <= 0) {
			return this.clearSongTimeouts();
		}
		for (const { delayMs: trackMs } of upcomingSegments(
			this.nowPlaying.segments,
			currentPos,
		)) {
			const delayMs = wallDelay(trackMs, this.speed);
			if (delayMs === null) continue;
			const id = setTimeout(() => {
				if (this.customSetting.autoSkipSegment)
					return this.skipCurrentSegment();
				sendSkipMessage(this);
			}, delayMs);
			this.songSegmentsTimeoutArray.push(id);
		}
	}

	currentSegment() {
		const { heardNow } = this;
		if (!heardNow) return null;
		return segmentAt(
			heardNow.segments,
			this.getCurrentSongPosition(),
		);
	}

	/**
	 * Skip the non-music part playing now. `asked` when a person did: it is
	 * then turned down while what follows is not fetched yet, as any jump is.
	 * By itself it goes there and waits for the audio.
	 */
	async skipCurrentSegment({ asked = false, skipThreshold = 1 } = {}) {
		const skipTo = this.currentSegment();
		if (!skipTo || !this.nowPlaying) return { success: false };
		if (
			Math.abs(
				this.nowPlaying.details.durationInSec - skipTo.segment[1],
			) <= skipThreshold
		) {
			this.stop();
			return { success: true, skipped: true, skipTo };
		}
		if (asked && !this.canReach(skipTo.segment[1])) return { success: false, processing: true, skipTo };
		// An in-place jump keeps the same resource, so playback never restarts
		if (this.seekTo(skipTo.segment[1])) {
			return { success: true, skipped: false, skipTo };
		}
		const resource = await createResource(
			this.nowPlaying.url,
			skipTo.segment[1],
		);
		if (!resource) return { success: false };
		this.playResource(resource, true);
		return { success: true, skipped: false, skipTo };
	}

	clearSongTimeouts() {
		for (const id of this.songSegmentsTimeoutArray) {
			clearTimeout(id);
		}
		this.songSegmentsTimeoutArray = [];
	}

	getCurrentSongPosition() {
		if (!this.isPlaying) return null;
		if (this.nativePlayback) {
			return (
				this.nativePlayback.positionAt(this.isPaused || this.stall.since !== null, Date.now()) ??
				this.startFrom
			);
		}
		// The stream's anchor is the real position once it can be seeked in
		// place: the wall clock has no idea a relocate happened
		const stream = this.nowPlaying?.volume;
		if (isSeekable(stream)) return stream.positionMs;
		if (this.isPaused)
			return (
				this.pauseTimestamp -
				this.startTime -
				this.pauseCounter +
				this.startFrom
			);
		return Date.now() - this.startTime - this.pauseCounter + this.startFrom;
	}
}
