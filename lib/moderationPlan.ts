import { parseOff } from "./commandOffPlan";

/**
 * The rules behind a server's moderation settings, kept free of Discord and of
 * files so they can be tested. lib/moderation.ts applies them.
 *
 * The settings themselves (queueLimit, maxSongMinutes, djOnly, ...) live with
 * the other server settings in lib/serverSettingPlan.ts, so they share its
 * levels, locks and role flags.
 */

// ---- Queue limit, song length, cooldown, volume ----

/** How many more songs someone may add, with `waiting` of theirs queued; Infinity with no limit. */
export function queueRoom(waiting: number, limit: number | undefined): number {
	if (!limit || limit <= 0) return Infinity;
	return Math.max(0, limit - waiting);
}

/** Whether a song of `seconds` is over a limit of `maxMinutes`. An unknown length is let through. */
export function tooLong(seconds: number | null | undefined, maxMinutes: number | undefined): boolean {
	if (!maxMinutes || maxMinutes <= 0) return false;
	if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return false;
	return seconds > maxMinutes * 60;
}

/** Milliseconds left before someone may add a song again; 0 when they may now. */
export function cooldownLeft(lastAt: number | undefined, cooldownSec: number | undefined, now: number): number {
	if (!cooldownSec || cooldownSec <= 0 || lastAt === undefined) return 0;
	return Math.max(0, lastAt + cooldownSec * 1000 - now);
}

/** A volume, in percent, held under the cap. */
export function capVolume(percent: number, maxPercent: number | undefined): number {
	if (!maxPercent || maxPercent <= 0) return percent;
	return Math.min(percent, maxPercent);
}

/**
 * A queue as the dashboard sent it back, with who added each song taken from
 * the queue as it was, song by song by URL, and never from what was sent.
 * Songs that were not in it are kept only when `keepNew`: someone held to
 * the queue limit may not add songs by naming them in a reorder.
 */
export function carryOwners<T extends { url: string; by?: string }>(
	before: readonly { url: string; by?: string }[],
	sent: readonly T[],
	keepNew: boolean,
): T[] {
	const owners = new Map<string, (string | undefined)[]>();
	for (const old of before) owners.set(old.url, [...(owners.get(old.url) ?? []), old.by]);
	return sent.flatMap((item) => {
		const { by: _sent, ...rest } = item;
		const known = owners.get(item.url);
		if (!known?.length) return keepNew ? [rest as T] : [];
		const by = known.shift();
		return [(by ? { ...rest, by } : rest) as T];
	});
}

// ---- Who may do what ----

/** Whether a command may be used in a text channel, or in its thread's parent. */
export function channelAllowed(
	channels: readonly string[] | undefined,
	channelId: string | null | undefined,
	parentId?: string | null,
): boolean {
	if (!channels?.length) return true;
	if (channelId && channels.includes(channelId)) return true;
	return !!parentId && channels.includes(parentId);
}

/**
 * The music channels that still exist, given a check of which do; with none
 * left, as with none chosen, the result is empty and commands work everywhere.
 * Without a check (the server not to hand) the list is kept as it is.
 */
export function liveChannels(
	channels: readonly string[] | undefined,
	exists: ((id: string) => boolean) | null,
): string[] | undefined {
	if (!channels || !exists) return channels ? [...channels] : undefined;
	return channels.filter(exists);
}

/** What happens when someone asks to skip. */
export type SkipPlan =
	/** Skipped at once */
	| { kind: "skip" }
	/** Listeners vote; `needed` votes skip it */
	| { kind: "vote"; needed: number }
	/** Only DJs skip here, and there is no vote to join */
	| { kind: "refuse" };

/**
 * Whether a skip goes through at once or to a vote.
 *
 *   dj          whether the person counts as a DJ (lib/serverSettingPlan isDj)
 *   force       whether they asked to skip without a vote
 *   djOnly      whether the server keeps skipping at once to DJs
 *   listeners   people (not bots) in the bot's voice channel, them included
 *   percent     the share of listeners whose votes skip it; 0 skips at once
 *
 * A DJ skips at once, and so does anyone listening alone. Someone else may
 * force a skip only where skipping is not kept to DJs. Where it is, and the
 * vote share is 0, nobody else skips at all.
 */
export function planSkip(input: {
	dj: boolean;
	force: boolean;
	djOnly: boolean;
	listeners: number;
	percent: number;
}): SkipPlan {
	if (input.dj) return { kind: "skip" };
	if (input.listeners <= 1) return { kind: "skip" };
	if (input.force && !input.djOnly) return { kind: "skip" };
	if (input.percent <= 0) return input.djOnly ? { kind: "refuse" } : { kind: "skip" };
	// Asking is the asker's own vote, so with others listening at least one
	// more is needed: nobody skips for everyone alone
	const needed = Math.max(2, Math.ceil((input.listeners * Math.min(100, input.percent)) / 100));
	return { kind: "vote", needed };
}

// ---- Blocking a member from the bot ----

export interface MemberBlock {
	id: string;
	/** The Discord user blocked */
	userId: string;
	/** The commands and command groups they may not use (lib/commandOffPlan.ts); without it, nothing of the bot */
	commands?: string[];
	/** Their name when blocked, to show; may be out of date */
	name?: string;
	/** When it ends, in ms since the epoch; null for never */
	until: number | null;
	reason?: string;
	/** Who blocked them, as shown */
	by: string;
	createdAt: number;
}

export const MAX_BLOCKS_PER_LEVEL = 500;
export const MAX_REASON = 200;
/** The longest a timed block may run: ten years. Past that, block forever. */
export const MAX_BLOCK_MS = 10 * 365 * 24 * 60 * 60 * 1000;

const SNOWFLAKE = /^\d{5,25}$/;

export function blockActive(block: MemberBlock, now: number) {
	return block.until === null || block.until > now;
}

export interface BlockRequest {
	userId?: unknown;
	/** ms since the epoch, or null for never */
	until?: unknown;
	reason?: unknown;
	/** Which commands and groups, or left out (or null) for all of the bot */
	commands?: unknown;
}

export type CheckedBlock = { userId: string; until: number | null; reason?: string; commands?: string[] };

/** Reads a request to block someone; an error code when it cannot be one. */
export function checkBlockRequest(request: BlockRequest, now: number): CheckedBlock | { error: string } {
	const userId = typeof request.userId === "string" ? request.userId.trim() : "";
	if (!SNOWFLAKE.test(userId)) return { error: "bad-user" };
	let until: number | null;
	if (request.until === null || request.until === undefined) until = null;
	else if (typeof request.until === "number" && Number.isFinite(request.until)) {
		if (request.until <= now) return { error: "past" };
		if (request.until - now > MAX_BLOCK_MS) return { error: "too-long" };
		until = Math.round(request.until);
	} else return { error: "bad-until" };
	if (request.reason !== undefined && request.reason !== null && typeof request.reason !== "string") {
		return { error: "bad-reason" };
	}
	const reason = typeof request.reason === "string" ? request.reason.trim().slice(0, MAX_REASON) : "";
	let commands: string[] | undefined;
	if (request.commands !== undefined && request.commands !== null) {
		const named = parseOff(request.commands);
		if (!named?.length) return { error: "bad-commands" };
		commands = named;
	}
	return { userId, until, ...(reason ? { reason } : {}), ...(commands ? { commands } : {}) };
}

/**
 * The list with `block` in it, still-running blocks only. A new block of the
 * same person takes the old one's place. Null when the list is full.
 */
export function withBlock(blocks: readonly MemberBlock[], block: MemberBlock, now: number): MemberBlock[] | null {
	const kept = blocks.filter((other) => blockActive(other, now) && other.userId !== block.userId);
	if (kept.length >= MAX_BLOCKS_PER_LEVEL) return null;
	return [...kept, block];
}

/** The block that keeps someone from all of the bot here: the server's own first, then the whole bot's. */
export function findBlock(
	levels: { server: readonly MemberBlock[]; global: readonly MemberBlock[] },
	userId: string,
	now: number,
): { block: MemberBlock; scope: "server" | "global" } | null {
	const whole = (block: MemberBlock) => block.userId === userId && !block.commands && blockActive(block, now);
	const own = levels.server.find(whole);
	if (own) return { block: own, scope: "server" };
	const all = levels.global.find(whole);
	return all ? { block: all, scope: "global" } : null;
}

// ---- The moderation log ----

export const LOG_KINDS = [
	"ban_added",
	"ban_changed",
	"ban_lifted",
	"song_banned",
	"ai_refused",
	"review_allowed",
	"review_blocked",
	"review_cleared",
	"review_stopped",
	"play_limited",
	"too_long",
	"age_restricted",
	"queue_limited",
	"blocked",
	"unblocked",
	"block_refused",
	"commands_off",
	"commands_on",
	"skipped",
	"vote_skipped",
	"stopped",
	"volume_capped",
] as const;
export type LogKind = (typeof LOG_KINDS)[number];

export interface LogEntry {
	id: string;
	at: number;
	kind: LogKind;
	/** The member it is about, or who did it, by Discord id */
	userId?: string;
	/** Who did it, as shown: a member's name or a dashboard account's */
	by?: string;
	/** A dashboard account with no name that did it, by the start of its id */
	account?: string;
	/** For a block: when it ends, in ms since the epoch; null for never */
	until?: number | null;
	/** For a banned song: whether the ban was the server's or every server's */
	scope?: "server" | "global";
	/** The song, where there is one */
	title?: string;
	url?: string;
	/** Anything else worth a line, in no language: a reason, a pattern, a vote count */
	detail?: string;
}

/** Entries kept per server; the oldest go first. */
export const MAX_LOG_ENTRIES = 500;
/** How long an entry is kept: 30 days, as the bot's other logs (see the privacy policy). */
export const LOG_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** The log with `entry` added, trimmed by age and count. */
export function withEntry(entries: readonly LogEntry[], entry: LogEntry, now: number): LogEntry[] {
	const kept = entries.filter((old) => now - old.at < LOG_KEEP_MS);
	kept.push(entry);
	return kept.length > MAX_LOG_ENTRIES ? kept.slice(kept.length - MAX_LOG_ENTRIES) : kept;
}
