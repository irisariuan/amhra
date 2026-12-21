import { normalizeTitle, titleMatches } from "./songBanPlan";

/**
 * Play limits: a song, or a kind of song, may only be played so many times in
 * a period, such as "this song at most 3 times a day in each channel".
 * Pure rules only; the stores and the checks at play time are in
 * lib/playLimit.ts.
 *
 * A limit names what it counts one of three ways:
 * - **video**: one YouTube video, by id.
 * - **name**: a title pattern, matched as song bans match (lib/songBanPlan.ts).
 * - **topic**: words such as "christmas songs", which the bot's AI model
 *   judges each song against. Judged lazily and cached: until a song has been
 *   judged it plays, and it is counted once the answer comes.
 *
 * And where plays are counted (`countIn`):
 * - **channel**: each voice channel counts on its own.
 * - **server**: the whole server counts together.
 * - **global**: every server together; only for limits set for all servers.
 *
 * Limits set for a server apply there; limits set for all servers apply in
 * every server. A song over any limit that applies is passed over.
 */

export type PlayLimitKind = "video" | "name" | "topic";
export type CountIn = "channel" | "server" | "global";

export interface PlayLimit {
	id: string;
	kind: PlayLimitKind;
	/** Video id, title pattern, or topic words. */
	value: string;
	/** For a video limit: the title when it was set, to show. */
	title?: string;
	/** Plays allowed in each period. */
	max: number;
	periodMs: number;
	countIn: CountIn;
	reason?: string;
	by: string;
	createdAt: number;
	editedBy?: string;
	editedAt?: number;
}

export const MAX_LIMITS_PER_LEVEL = 200;
export const MAX_PLAYS = 1000;
export const MIN_PERIOD_MS = 60 * 1000;
export const MAX_PERIOD_MS = 365 * 24 * 60 * 60 * 1000;
export const MAX_VALUE_LENGTH = 100;
const MAX_REASON_LENGTH = 200;
const VIDEO_ID = /^[\w-]{11}$/;

/** What is known about a song when a limit is checked. */
export interface LimitSong {
	videoId?: string | null;
	title?: string | null;
}

/**
 * Whether a limit counts a song. A topic limit is answered by `topicMatch`:
 * true or false once the model has judged the song, null while it has not.
 */
export function limitMatches(
	limit: PlayLimit,
	song: LimitSong,
	topicMatch: (topic: string) => boolean | null = () => null,
): boolean | null {
	if (limit.kind === "video") return !!song.videoId && song.videoId === limit.value;
	if (limit.kind === "name") return !!song.title && titleMatches(limit.value, song.title);
	return topicMatch(limit.value);
}

/** Where a limit's plays are counted, for a play in a guild and voice channel. */
export function bucketOf(level: string, limit: PlayLimit, guildId: string, channelId: string | null): string | null {
	const place =
		limit.countIn === "global" ? "*" : limit.countIn === "server" ? guildId : channelId ? `${guildId}/${channelId}` : null;
	// A channel limit with no known channel cannot be counted
	return place ? `${level}|${limit.id}|${place}` : null;
}

/** Plays still inside the period, oldest first. */
export function playsInPeriod(plays: number[], periodMs: number, now = Date.now()): number[] {
	return plays.filter((at) => at > now - periodMs);
}

/** When a limit allows the next play: when the oldest play in the period drops out. Null if it allows one now. */
export function nextAllowedAt(plays: number[], limit: PlayLimit, now = Date.now()): number | null {
	const inside = playsInPeriod(plays, limit.periodMs, now);
	if (inside.length < limit.max) return null;
	// The plays that must drop out before one more fits
	return inside[inside.length - limit.max] + limit.periodMs;
}

/** What the dashboard sends to add or change a limit. */
export interface LimitRequest {
	kind: unknown;
	value: unknown;
	max: unknown;
	periodMs: unknown;
	countIn: unknown;
	reason: unknown;
}

export type CheckedLimit = {
	kind: PlayLimitKind;
	value: string;
	max: number;
	periodMs: number;
	countIn: CountIn;
	reason?: string;
};

/** Check a limit as asked for. `global` counting is only for the all-servers level. */
export function checkLimitRequest(
	body: LimitRequest,
	level: "global" | "server",
	videoIdOf: (text: string) => string | null,
): CheckedLimit | { error: string } {
	if (body.kind !== "video" && body.kind !== "name" && body.kind !== "topic") {
		return { error: "kind must be video, name or topic" };
	}
	if (typeof body.value !== "string" || !body.value.trim()) return { error: "value is required" };
	let value = body.value.trim().replace(/\s+/g, " ");
	if (value.length > MAX_VALUE_LENGTH) return { error: `At most ${MAX_VALUE_LENGTH} characters` };
	if (body.kind === "video") {
		const id = VIDEO_ID.test(value) ? value : videoIdOf(value);
		if (!id) return { error: "Not a YouTube video link" };
		value = id;
	} else if (normalizeTitle(value).replace(/[*\s]/g, "").length < 2) {
		return { error: "Needs at least 2 characters besides * and spaces" };
	}
	if (typeof body.max !== "number" || !Number.isInteger(body.max) || body.max < 1 || body.max > MAX_PLAYS) {
		return { error: `max must be a whole number from 1 to ${MAX_PLAYS}` };
	}
	if (
		typeof body.periodMs !== "number" ||
		!Number.isFinite(body.periodMs) ||
		body.periodMs < MIN_PERIOD_MS ||
		body.periodMs > MAX_PERIOD_MS
	) {
		return { error: "The period must be from 1 minute to 1 year" };
	}
	if (body.countIn !== "channel" && body.countIn !== "server" && body.countIn !== "global") {
		return { error: "countIn must be channel, server or global" };
	}
	if (body.countIn === "global" && level !== "global") {
		return { error: "Only limits for all servers can count across every server" };
	}
	let reason: string | undefined;
	if (body.reason !== undefined && body.reason !== null) {
		if (typeof body.reason !== "string") return { error: "reason must be text" };
		reason = body.reason.trim().slice(0, MAX_REASON_LENGTH) || undefined;
	}
	return {
		kind: body.kind,
		value,
		max: body.max,
		periodMs: Math.round(body.periodMs),
		countIn: body.countIn,
		...(reason ? { reason } : {}),
	};
}
