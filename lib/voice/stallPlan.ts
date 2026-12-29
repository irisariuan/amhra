/**
 * When a song counts as stalled, what is done about it, and what a download is
 * busy with, without the wiring (that is in lib/voice/stallWatch.ts).
 */

/** Shorter silences than this are not worth a word. */
export const SHOW_STALL_MS = 1_000;
/** A song that loads faster than this shows no loading. */
export const SHOW_LOADING_MS = 300;

/**
 * Whether a song's audio is moving, judged from where the player says it is
 * about once a second: the same place twice in a row, with nothing holding it
 * there, is a stall.
 */
export class StallWatch {
	/** When the audio stopped coming; null while it comes. */
	since: number | null = null;
	/** Times the song was started again where it stopped, since it last got further. */
	tries = 0;
	/** When that was last done. */
	triedAt = 0;
	/** It is being started again right now. */
	recovering = false;
	private last: { ms: number; at: number } | null = null;
	/** The furthest it was when last started again. */
	private stuckAt: number | null = null;

	/** Another song, or none. */
	reset() {
		this.moved();
		this.tries = 0;
		this.triedAt = 0;
		this.recovering = false;
		this.stuckAt = null;
	}

	/** Put somewhere else in the same song: what was reported before says nothing now. */
	moved() {
		this.since = null;
		this.last = null;
	}

	/** The player said itself that it ran out of audio. True when that is news. */
	starved(now: number) {
		// Its next report may still count what played before it ran out
		this.last = null;
		if (this.since !== null) return false;
		this.since = now;
		return true;
	}

	/** It was started again at `ms`: judged from there. */
	retried(ms: number, now: number) {
		this.tries++;
		this.triedAt = now;
		this.stuckAt = ms;
		this.last = null;
	}

	/**
	 * Where it is now. `held` while it is meant to stand still (paused, or at
	 * speed zero). Says when it stopped or went on, and null for no change.
	 */
	report(ms: number, now: number, held: boolean): "stalled" | "moving" | null {
		if (held) {
			const was = this.since !== null;
			this.moved();
			return was ? "moving" : null;
		}
		const before = this.last;
		this.last = { ms, at: now };
		if (!before) return null;
		if (before.ms === ms) {
			if (this.since !== null) return null;
			this.since = before.at;
			return "stalled";
		}
		if (this.stuckAt !== null && ms > this.stuckAt) {
			this.tries = 0;
			this.stuckAt = null;
		}
		if (this.since === null) return null;
		this.since = null;
		return "moving";
	}

	/** Since when it is stalled, once that is long enough to show. */
	shown(now: number) {
		return this.since !== null && now - this.since >= SHOW_STALL_MS ? this.since : null;
	}
}

/** Nothing is downloading it any more: this long, in case the last of it just landed. */
export const DEAD_DOWNLOAD_MS = 4_000;
/** Whether it still downloads cannot be told (the voice process does it itself). */
export const UNKNOWN_DOWNLOAD_MS = 20_000;
/** The longest a download that is still going is waited for. */
export const SLOW_DOWNLOAD_MS = 90_000;
/** Times a song is started again before it is left. */
export const MAX_TRIES = 2;

/**
 * What to do about a stalled song: go on waiting, start it again where it
 * stopped, or leave it for the next one. `downloading` is null when it cannot
 * be told.
 */
export function planStall(
	stall: { since: number; triedAt: number; tries: number },
	downloading: boolean | null,
	now: number,
): "wait" | "retry" | "leave" {
	const quiet = now - Math.max(stall.since, stall.triedAt);
	const patience = downloading ? SLOW_DOWNLOAD_MS : downloading === null ? UNKNOWN_DOWNLOAD_MS : DEAD_DOWNLOAD_MS;
	if (quiet < patience) return "wait";
	// A download this slow would be no faster the second time
	if (downloading) return "leave";
	return stall.tries < MAX_TRIES ? "retry" : "leave";
}

/**
 * What a download is busy with, for people to read:
 * - `asking`: asking YouTube for the song
 * - `held`: YouTube makes it wait
 * - `otherWay`: the first way was refused, another is tried
 * - `browser`: the last way, a browser, which is the slowest
 * - `downloading`: the audio is coming
 */
export type FetchStage = "asking" | "held" | "otherWay" | "browser" | "downloading";

/** What a line the fetcher printed says it is doing now; null when it says nothing about that. */
export function stageOf(line: string): FetchStage | null {
	if (/^progress \d/.test(line)) return "downloading";
	if (/^web page: YouTube asks to wait/.test(line)) return "held";
	if (/^(web page|yt-dlp): /.test(line)) return "otherWay";
	return null;
}
