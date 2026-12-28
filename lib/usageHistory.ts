import { rmSync } from "node:fs";
import { logger } from "./log/logger";
import { allows } from "./privacyChoices";
import { trimUsage } from "./privacyPlan";
import { dropRecords, iso, ms, putRecords, readRecordFile, type RecordStore, type Row, writeRecordFile } from "./records";

const log = logger("data");

/**
 * Which commands each person used, unless they turned usage history off
 * with `/privacy` (it is on by default): shown back to them as their own stats. Only the command's
 * name, how it was given and where, never what they typed or said. Kept
 * 90 days, in the database's CommandUse table (lib/records.ts), and in
 * data/usageHistory.json until the files are left.
 */

export type UsageKind = "slash" | "voice" | "context";

export interface UsageEvent {
	at: number;
	kind: UsageKind;
	/** The command's name, like `play`. */
	name: string;
	guildId?: string;
}

const WRITE_DELAY_MS = 5_000;

let file = `${process.cwd()}/data/usageHistory.json`;
let data: Record<string, UsageEvent[]> | null = null;
let lost = false;
let writeTimer: ReturnType<typeof setTimeout> | null = null;

/** Point the store at another file, for tests. Drops what was loaded. */
export function useUsageFile(path: string) {
	file = path;
	data = null;
	lost = false;
	if (writeTimer) clearTimeout(writeTimer);
	writeTimer = null;
}

function load() {
	if (data) return data;
	const saved = readRecordFile<Record<string, UsageEvent[]>>(file);
	data = saved.value ?? {};
	lost = saved.lost;
	return data;
}

const toRow = (userId: string, { at, kind, name, guildId }: UsageEvent): Row => ({
	id: `${userId}:${at}:${kind}:${name}`,
	userId,
	at: iso(at),
	kind,
	name,
	guildId: guildId ?? null,
});

function fromRows(rows: Row[]) {
	const users: Record<string, UsageEvent[]> = {};
	for (const row of rows) {
		const { userId, kind, name, guildId } = row as unknown as UsageEvent & { userId: string };
		(users[userId] ??= []).push({ at: ms(row.at), kind, name, ...(guildId ? { guildId } : {}) });
	}
	for (const events of Object.values(users)) events.sort((a, b) => a.at - b.at);
	return users;
}

export const usageRecords: RecordStore = {
	table: "commandUse",
	rows: () => Object.entries(load()).flatMap(([userId, events]) => events.map((event) => toRow(userId, event))),
	lost: () => (load(), lost),
	restore(rows) {
		lost = false;
		if (!rows.length) return;
		const store = load();
		for (const [userId, events] of Object.entries(fromRows(rows))) store[userId] = [...events, ...(store[userId] ?? [])];
		flushUsage();
	},
	replace(rows) {
		data = fromRows(rows);
	},
	removeFiles: () => rmSync(file, { force: true }),
};

/** Write now rather than in a few seconds. */
export function flushUsage() {
	if (writeTimer) clearTimeout(writeTimer);
	writeTimer = null;
	if (!data) return;
	try {
		writeRecordFile(file, data);
	} catch (error) {
		log.warn("Failed to save usage history", { error });
	}
}

function scheduleWrite() {
	if (writeTimer) return;
	writeTimer = setTimeout(flushUsage, WRITE_DELAY_MS);
	writeTimer.unref?.();
}

function dropTrimmed(userId: string, before: UsageEvent[], after: UsageEvent[]) {
	const kept = new Set(after);
	const gone = before.filter((event) => !kept.has(event)).map((event) => toRow(userId, event).id);
	if (gone.length) dropRecords("commandUse", { id: { in: gone } });
}

/** Note a command they used, if they turned usage history on. */
export function recordUsage(userId: string, event: Omit<UsageEvent, "at">, now = Date.now()) {
	if (!allows(userId, "usageHistory")) return;
	const store = load();
	const before = store[userId] ?? [];
	// Two in one request, like "skip, skip": each is a row of its own
	while (before.some((old) => old.at === now && old.kind === event.kind && old.name === event.name)) now++;
	const use = { ...event, at: now };
	store[userId] = trimUsage([...before, use], now);
	putRecords("commandUse", [toRow(userId, use)]);
	dropTrimmed(userId, before, store[userId]);
	scheduleWrite();
}

/** What they used in the last 90 days, oldest first. */
export function usageOf(userId: string, now = Date.now()): UsageEvent[] {
	return trimUsage(load()[userId] ?? [], now);
}

/** Delete all of it. Returns how many uses were deleted. */
export function forgetUsage(userId: string) {
	const store = load();
	const count = store[userId]?.length ?? 0;
	// Asked of the database too, even if none are known here: it may not have been read yet
	dropRecords("commandUse", { userId }, true);
	if (!(userId in store)) return 0;
	delete store[userId];
	flushUsage();
	return count;
}

/** Drop what is past 90 days, for everyone. */
export function pruneUsage(now = Date.now()) {
	const store = load();
	let changed = false;
	for (const [userId, events] of Object.entries(store)) {
		const kept = trimUsage(events, now);
		if (kept.length === events.length) continue;
		changed = true;
		dropTrimmed(userId, events, kept);
		if (kept.length) store[userId] = kept;
		else delete store[userId];
	}
	if (changed) flushUsage();
}

process.once("exit", flushUsage);
