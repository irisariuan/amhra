import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { logger } from "./log/logger";
import { allows } from "./privacyChoices";
import { trimUsage } from "./privacyPlan";

const log = logger("data");

/**
 * Which commands each person used, unless they turned usage history off
 * with `/privacy` (it is on by default): shown back to them as their own stats. Only the command's
 * name, how it was given and where, never what they typed or said. Kept
 * 90 days.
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
let writeTimer: ReturnType<typeof setTimeout> | null = null;

/** Point the store at another file, for tests. Drops what was loaded. */
export function useUsageFile(path: string) {
	file = path;
	data = null;
	if (writeTimer) clearTimeout(writeTimer);
	writeTimer = null;
}

function load() {
	if (data) return data;
	try {
		data = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, UsageEvent[]>) : {};
	} catch (error) {
		log.warn("Usage history unreadable, starting afresh", { error });
		data = {};
	}
	return data;
}

/** Write now rather than in a few seconds. */
export function flushUsage() {
	if (writeTimer) clearTimeout(writeTimer);
	writeTimer = null;
	if (!data) return;
	try {
		writeFileSync(`${file}.tmp`, JSON.stringify(data));
		renameSync(`${file}.tmp`, file);
	} catch (error) {
		log.warn("Failed to save usage history", { error });
	}
}

function scheduleWrite() {
	if (writeTimer) return;
	writeTimer = setTimeout(flushUsage, WRITE_DELAY_MS);
	writeTimer.unref?.();
}

/** Note a command they used, if they turned usage history on. */
export function recordUsage(userId: string, event: Omit<UsageEvent, "at">, now = Date.now()) {
	if (!allows(userId, "usageHistory")) return;
	const store = load();
	store[userId] = trimUsage([...(store[userId] ?? []), { ...event, at: now }], now);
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
		if (kept.length) store[userId] = kept;
		else delete store[userId];
	}
	if (changed) flushUsage();
}

process.once("exit", flushUsage);
