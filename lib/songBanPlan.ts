/**
 * Song bans: songs a server, or every server, will not play.
 *
 * Pure rules only; the store, the routes and the checks at play time are in
 * lib/songBan.ts. A ban names a song one of two ways:
 *
 * - **video**: one YouTube video, by its id.
 * - **name**: a pattern matched against song titles. Case, width (full-width
 *   ＡＢＣ is ABC) and runs of spaces are ignored, and `*` stands for anything,
 *   so `never gonna*up` matches "Never Gonna Give You Up". With no `*`, the
 *   pattern only has to appear somewhere in the title.
 *
 * A ban lasts until a time, or for good when `until` is null. Bans that have
 * run out are ignored, and dropped the next time their level is saved.
 */

export type SongBanKind = "video" | "name";

export interface SongBan {
	id: string;
	kind: SongBanKind;
	/** The video id for a video ban; the pattern, as typed, for a name ban. */
	value: string;
	/** For a video ban: the song's title when it was banned, to show. */
	title?: string;
	/** Epoch ms the ban ends at; null for a permanent ban. */
	until: number | null;
	reason?: string;
	/** Who made it, as shown on the dashboard. */
	by: string;
	createdAt: number;
	/** Who last changed it, and when, if anyone did. */
	editedBy?: string;
	editedAt?: number;
}

/** What is known about a song when it is checked. */
export interface SongFacts {
	videoId?: string | null;
	title?: string | null;
}

export type BanScope = "global" | "server";

export interface FoundBan {
	scope: BanScope;
	ban: SongBan;
}

export const MAX_BANS_PER_LEVEL = 500;
export const MAX_PATTERN_LENGTH = 100;
export const MAX_REASON_LENGTH = 200;
/** A pattern needs this many characters besides `*` and spaces, so one cannot ban every song. */
export const MIN_PATTERN_CHARS = 2;
/** The longest a timed ban may run; longer is what a permanent ban is for. */
export const MAX_BAN_MS = 10 * 365 * 24 * 60 * 60 * 1000;

const VIDEO_ID = /^[\w-]{11}$/;

/** Text as it is compared: width and case folded, spaces collapsed. */
export function normalizeTitle(text: string): string {
	return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Whether a title matches a name pattern. */
export function titleMatches(pattern: string, title: string): boolean {
	const pieces = normalizeTitle(pattern)
		.split("*")
		.map((piece) => piece.trim())
		.filter(Boolean);
	if (!pieces.length) return false;
	const text = normalizeTitle(title);
	// Each piece in order, each after the last: a glob with `*` on both ends
	let from = 0;
	for (const piece of pieces) {
		const at = text.indexOf(piece, from);
		if (at < 0) return false;
		from = at + piece.length;
	}
	return true;
}

export function isActive(ban: SongBan, now = Date.now()): boolean {
	return ban.until === null || ban.until > now;
}

export function banMatches(ban: SongBan, song: SongFacts): boolean {
	if (ban.kind === "video") return !!song.videoId && song.videoId === ban.value;
	return !!song.title && titleMatches(ban.value, song.title);
}

/**
 * The ban that stops a song, if any. The server's own bans are looked at
 * first, so the reason shown is the one closest to the people listening.
 */
export function findBan(
	levels: { server?: SongBan[]; global?: SongBan[] },
	song: SongFacts,
	now = Date.now(),
): FoundBan | null {
	for (const scope of ["server", "global"] as const) {
		const ban = (levels[scope] ?? []).find((ban) => isActive(ban, now) && banMatches(ban, song));
		if (ban) return { scope, ban };
	}
	return null;
}

/** What the dashboard sends to add a ban. */
export interface BanRequest {
	kind: unknown;
	value: unknown;
	until: unknown;
	reason: unknown;
}

export type CheckedBan =
	| { kind: "video"; videoId: string; until: number | null; reason?: string }
	| { kind: "name"; pattern: string; until: number | null; reason?: string };

/**
 * Check a request to add a ban. A video ban takes a YouTube link or id; the
 * caller passes `videoIdOf` to read links, so this stays free of YouTube code.
 */
export function checkBanRequest(
	body: BanRequest,
	videoIdOf: (text: string) => string | null,
	now = Date.now(),
): CheckedBan | { error: string } {
	if (body.kind !== "video" && body.kind !== "name") return { error: "kind must be video or name" };
	if (typeof body.value !== "string" || !body.value.trim()) return { error: "value is required" };
	const value = body.value.trim();

	let until: number | null;
	if (body.until === null || body.until === undefined) until = null;
	else if (typeof body.until === "number" && Number.isFinite(body.until)) {
		if (body.until <= now) return { error: "until must be in the future" };
		if (body.until - now > MAX_BAN_MS) return { error: "until is too far away; make it permanent instead" };
		until = Math.round(body.until);
	} else return { error: "until must be a time or null" };

	let reason: string | undefined;
	if (body.reason !== undefined && body.reason !== null) {
		if (typeof body.reason !== "string") return { error: "reason must be text" };
		reason = body.reason.trim().slice(0, MAX_REASON_LENGTH) || undefined;
	}

	if (body.kind === "video") {
		const videoId = VIDEO_ID.test(value) ? value : videoIdOf(value);
		if (!videoId) return { error: "Not a YouTube video link" };
		return { kind: "video", videoId, until, reason };
	}
	if (value.length > MAX_PATTERN_LENGTH) return { error: `A pattern is at most ${MAX_PATTERN_LENGTH} characters` };
	if (normalizeTitle(value).replace(/[*\s]/g, "").length < MIN_PATTERN_CHARS) {
		return { error: `A pattern needs at least ${MIN_PATTERN_CHARS} characters besides * and spaces` };
	}
	return { kind: "name", pattern: value, until, reason };
}

/**
 * The video whose title an edit needs looked up: only a video ban moved to a
 * different video. Null for a name ban (its pattern is no video), an unchanged
 * video, or text that is no video at all.
 */
export function videoToLookUp(
	old: Pick<SongBan, "kind" | "value"> | undefined,
	value: unknown,
	videoIdOf: (text: string) => string | null,
): string | null {
	if (old?.kind !== "video" || typeof value !== "string") return null;
	const text = value.trim();
	const videoId = VIDEO_ID.test(text) ? text : videoIdOf(text);
	return videoId && videoId !== old.value ? videoId : null;
}

/**
 * A level's bans with a new one added: run-out bans dropped, and one that
 * names the same song (same video, or same pattern once folded) replaced
 * rather than kept twice. Null when the level is full.
 */
export function withBan(bans: SongBan[], ban: SongBan, now = Date.now()): SongBan[] | null {
	const same = (other: SongBan) =>
		other.kind === ban.kind &&
		(ban.kind === "video"
			? other.value === ban.value
			: normalizeTitle(other.value) === normalizeTitle(ban.value));
	const kept = bans.filter((other) => isActive(other, now) && !same(other));
	if (kept.length >= MAX_BANS_PER_LEVEL) return null;
	return [...kept, ban];
}
