import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { aiReviewLevel, cachedTopic, judgeTopic } from "./aiReview";
import { isAllowed, type ReviewSong } from "./aiReviewPlan";
import { GLOBAL_SERVER_ID } from "./guildSetting";
import type { CustomAudioPlayer } from "./custom";
import { Language } from "./interaction";
import { languageText } from "./language";
import { logger } from "./log/logger";
import { dropRecords, iso, ms, putRecords, readRecordFile, type RecordStore, type Row, writeRecordFile } from "./records";
import { notify, playerLanguage } from "./songBan";
import { settingStore } from "./settingStore";
import {
	bucketOf,
	limitMatches,
	MAX_LIMITS_PER_LEVEL,
	nextAllowedAt,
	playsInPeriod,
	type CheckedLimit,
	type LimitSong,
	type PlayLimit,
} from "./playLimitPlan";

const log = logger("data");

/**
 * Play limits (rules in lib/playLimitPlan.ts): the limits each level set, the
 * plays counted against them, and the checks playback calls.
 */

const store = settingStore<{ limits: PlayLimit[] }>(`${process.cwd()}/data/playLimits.json`);

type Song = LimitSong & ReviewSong;

// ---- Limits ----

export function levelLimits(level: string): PlayLimit[] {
	return store.get(level).limits ?? [];
}

export function addLimit(level: string, checked: CheckedLimit, extra: { by: string; title?: string | null }, now = Date.now()) {
	const limits = levelLimits(level);
	if (limits.length >= MAX_LIMITS_PER_LEVEL) return null;
	const limit: PlayLimit = {
		id: randomUUID(),
		...checked,
		...(checked.kind === "video" && extra.title ? { title: extra.title } : {}),
		by: extra.by,
		createdAt: now,
	};
	store.replace(level, { limits: [...limits, limit] });
	return limit;
}

export function editLimit(
	level: string,
	id: string,
	checked: CheckedLimit,
	extra: { by: string; title?: string | null },
	now = Date.now(),
): PlayLimit | null {
	const limits = levelLimits(level);
	const old = limits.find((limit) => limit.id === id);
	if (!old) return null;
	const sameSong = old.kind === checked.kind && old.value === checked.value;
	const title = checked.kind === "video" ? (sameSong ? old.title : extra.title) : undefined;
	const next: PlayLimit = {
		id,
		...checked,
		...(title ? { title } : {}),
		by: old.by,
		createdAt: old.createdAt,
		editedBy: extra.by,
		editedAt: now,
	};
	store.replace(level, { limits: limits.map((limit) => (limit.id === id ? next : limit)) });
	// What counts changed: plays counted under the old one no longer apply
	if (!sameSong || old.countIn !== next.countIn) forgetPlays(level, id);
	return next;
}

export function removeLimit(level: string, id: string): boolean {
	const limits = levelLimits(level);
	if (!limits.some((limit) => limit.id === id)) return false;
	const kept = limits.filter((limit) => limit.id !== id);
	store.replace(level, kept.length ? { limits: kept } : {});
	forgetPlays(level, id);
	return true;
}

// ---- Plays, by bucket (lib/playLimitPlan.ts bucketOf), kept across restarts:
// in the database's PlayCount table (lib/records.ts), and in
// data/playLimitLog.json until the files are left ----

let playFile = `${process.cwd()}/data/playLimitLog.json`;
let plays: Map<string, number[]> | null = null;
let lost = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** The longest any play needs keeping. */
const KEEP_MS = 366 * 24 * 60 * 60 * 1000;

/** Point the stores at other files, for tests. */
export function usePlayLimitFiles(limitFile: string, logFile: string) {
	store.use(limitFile);
	playFile = logFile;
	plays = null;
	lost = false;
}

function loadPlays(): Map<string, number[]> {
	if (plays) return plays;
	plays = new Map();
	const saved = readRecordFile<Record<string, number[]>>(playFile);
	lost = saved.lost;
	for (const [bucket, times] of Object.entries(saved.value ?? {})) {
		if (Array.isArray(times)) plays.set(bucket, times.filter((at) => typeof at === "number"));
	}
	return plays;
}

const toRow = (bucket: string, at: number): Row => ({ id: `${bucket}:${at}`, bucket, at: iso(at) });

function fromRows(rows: Row[]) {
	const buckets = new Map<string, number[]>();
	for (const row of rows) {
		const bucket = row.bucket as string;
		buckets.set(bucket, [...(buckets.get(bucket) ?? []), ms(row.at)]);
	}
	for (const times of buckets.values()) times.sort((a, b) => a - b);
	return buckets;
}

export const playRecords: RecordStore = {
	table: "playCount",
	rows: () => [...loadPlays()].flatMap(([bucket, times]) => times.map((at) => toRow(bucket, at))),
	lost: () => (loadPlays(), lost),
	restore(rows) {
		lost = false;
		if (!rows.length) return;
		const all = loadPlays();
		for (const [bucket, times] of fromRows(rows)) all.set(bucket, [...times, ...(all.get(bucket) ?? [])]);
		savePlaysSoon();
	},
	replace(rows) {
		plays = fromRows(rows);
	},
	removeFiles: () => rmSync(playFile, { force: true }),
};

function savePlaysSoon() {
	if (saveTimer) return;
	saveTimer = setTimeout(flushPlays, 5000);
	saveTimer.unref?.();
}

/** Write now what is waiting to be written. */
export function flushPlays() {
	if (!saveTimer) return;
	clearTimeout(saveTimer);
	saveTimer = null;
	try {
		writeRecordFile(playFile, Object.fromEntries(loadPlays()));
	} catch (error) {
		log.warn("Could not save the play limit log", { error });
	}
}
process.once("exit", flushPlays);

function forgetPlays(level: string, id: string) {
	const all = loadPlays();
	for (const bucket of [...all.keys()]) if (bucket.startsWith(`${level}|${id}|`)) all.delete(bucket);
	dropRecords("playCount", { bucket: { startsWith: `${level}|${id}|` } });
	savePlaysSoon();
}

function playsOf(bucket: string, limit: PlayLimit, now: number) {
	const all = loadPlays();
	const before = all.get(bucket) ?? [];
	const kept = playsInPeriod(before, Math.min(limit.periodMs, KEEP_MS), now);
	if (kept.length < before.length) {
		const still = new Set(kept);
		dropRecords("playCount", { id: { in: before.filter((at) => !still.has(at)).map((at) => toRow(bucket, at).id) } });
	}
	if (kept.length) all.set(bucket, kept);
	else all.delete(bucket);
	return kept;
}

/** Forget every counted play, for tests. */
export function forgetAllPlays() {
	plays = new Map();
}

// ---- Checks ----

export interface Place {
	guildId: string;
	/** The voice channel the queue plays in, if known */
	channelId: string | null;
}

/** Every limit that applies in a guild, with the level it belongs to. */
function limitsIn(guildId: string): { level: string; limit: PlayLimit }[] {
	return [
		...levelLimits(guildId).map((limit) => ({ level: guildId, limit })),
		...levelLimits(GLOBAL_SERVER_ID).map((limit) => ({ level: GLOBAL_SERVER_ID, limit })),
	];
}

/** Whether a server's topic limits may ask the model: AI review allowed there, or set for all servers. */
function topicsAllowed(level: string, guildId: string) {
	return level === GLOBAL_SERVER_ID || isAllowed(aiReviewLevel(guildId), aiReviewLevel(GLOBAL_SERVER_ID));
}

export interface LimitHit {
	level: string;
	limit: PlayLimit;
	/** When one more play is allowed */
	nextAt: number;
}

/**
 * The first limit a play here would go over, from what is known now: a
 * topic limit only counts once the song has been judged.
 */
export function limitHit(place: Place, song: Song, now = Date.now()): LimitHit | null {
	for (const { level, limit } of limitsIn(place.guildId)) {
		if (limit.kind === "topic" && !topicsAllowed(level, place.guildId)) continue;
		if (limitMatches(limit, song, (topic) => cachedTopic(song, topic)) !== true) continue;
		const bucket = bucketOf(level, limit, place.guildId, place.channelId);
		if (!bucket) continue;
		const nextAt = nextAllowedAt(playsOf(bucket, limit, now), limit, now);
		if (nextAt !== null) return { level, limit, nextAt };
	}
	return null;
}

function count(level: string, limit: PlayLimit, place: Place, now: number) {
	const bucket = bucketOf(level, limit, place.guildId, place.channelId);
	if (!bucket) return;
	const before = playsOf(bucket, limit, now);
	while (before.includes(now)) now++;
	loadPlays().set(bucket, [...before, now]);
	putRecords("playCount", [toRow(bucket, now)]);
	savePlaysSoon();
}

/**
 * A song started here: count it against every limit it is known to match,
 * and judge the topic limits not yet known in the background. `onOver` is
 * called if a topic judged late shows this very play is over its limit (the
 * play is then not counted, since it is about to be skipped).
 */
export function countPlay(place: Place, song: Song, onOver: (hit: LimitHit) => void, now = Date.now()) {
	const later: { level: string; limit: PlayLimit }[] = [];
	for (const { level, limit } of limitsIn(place.guildId)) {
		if (limit.kind === "topic" && !topicsAllowed(level, place.guildId)) continue;
		const matched = limitMatches(limit, song, (topic) => cachedTopic(song, topic));
		if (matched === true) count(level, limit, place, now);
		else if (matched === null) later.push({ level, limit });
	}
	if (!later.length) return;
	void (async () => {
		for (const { level, limit } of later) {
			if ((await judgeTopic(song, limit.value)) !== true) continue;
			const bucket = bucketOf(level, limit, place.guildId, place.channelId);
			if (!bucket) continue;
			const at = Date.now();
			const nextAt = nextAllowedAt(playsOf(bucket, limit, at), limit, at);
			if (nextAt !== null) return onOver({ level, limit, nextAt });
			count(level, limit, place, now);
		}
	})().catch((error) => log.warn("Topic check for play limits failed", { error }));
}

/** Judge the topic limits for a song ahead of time, so they are known when it comes up. */
export function prejudgeTopics(guildId: string, song: Song) {
	for (const { level, limit } of limitsIn(guildId)) {
		if (limit.kind !== "topic" || !topicsAllowed(level, guildId)) continue;
		if (cachedTopic(song, limit.value) === null) void judgeTopic(song, limit.value);
	}
}

// ---- Notices ----

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A period in the largest whole unit: "3 days", "12 hr", "90 min". */
export function periodText(ms: number, language: Language): string {
	if (ms % DAY === 0) return languageText("period_days", language, { n: ms / DAY });
	if (ms % HOUR === 0) return languageText("period_hours", language, { n: ms / HOUR });
	return languageText("period_minutes", language, { n: Math.round(ms / MINUTE) });
}

/** The notice that a song was passed over for a play limit; posted unless `send` is false. */
export function announceLimited(player: CustomAudioPlayer, title: string, hit: LimitHit, send = true) {
	const language = playerLanguage(player);
	const content = languageText("play_limit_skipped", language, {
		title,
		max: hit.limit.max,
		period: periodText(hit.limit.periodMs, language),
		where: languageText(`play_limit_where_${hit.limit.countIn}`, language),
		next: `<t:${Math.ceil(hit.nextAt / 1000)}:R>`,
	});
	if (send) notify(player, content);
	return content;
}
