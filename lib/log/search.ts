import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { LOG_KEEP_DAYS } from "../privacyPlan";
import { type LogArea, type LogEntry, type LogLevel, logFileOf, parseLogFile } from "./entry";
import { flushLog, logDir, recentLog } from "./logger";

const DAY_MS = 24 * 60 * 60_000;
/** A search that finds little stops here and says where to go on, so none holds the bot up for long. */
const MAX_MS = 1500;

export interface LogQuery {
	/** Only lines older than the one with this id */
	before?: number;
	limit: number;
	/** Each has to be somewhere in the line, its detail, or the names of its area and server */
	words?: string[];
	level?: LogLevel;
	area?: LogArea;
	guildId?: string;
	/** What the reader sees in place of an area, in their language */
	areaNames?: ReadonlyMap<string, string>;
	guildName?: (guildId: string) => string | undefined;
}

/** Whether a line is one of those asked for. */
export function logMatches(entry: LogEntry, query: Omit<LogQuery, "limit" | "before">) {
	if (query.level && entry.level !== query.level) return false;
	if (query.area && entry.area !== query.area) return false;
	if (query.guildId && entry.guildId !== query.guildId) return false;
	if (!query.words?.length) return true;
	const { guildId } = entry;
	const text = [entry.message, entry.detail, query.areaNames?.get(entry.area) ?? entry.area, guildId, guildId && query.guildName?.(guildId)]
		.filter(Boolean)
		.join(" ")
		.toLowerCase();
	return query.words.every((word) => text.includes(word));
}

/**
 * Lines of the log, newest first: from memory, and past that from the files of
 * the last 30 days, a day at a time and only as far back as it takes. `next`
 * goes in `before` for the ones after these; null once there are no more.
 */
export async function searchLog(
	query: LogQuery,
	{ signal, now = Date.now(), maxMs = MAX_MS }: { signal?: AbortSignal; now?: number; maxMs?: number } = {},
): Promise<{ entries: LogEntry[]; next: number | null }> {
	const found: LogEntry[] = [];
	const before = query.before ?? Number.POSITIVE_INFINITY;
	/** Takes them in, newest first; true once there are enough */
	const take = (lines: readonly LogEntry[], until: number) => {
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i];
			if (line.id >= until || !logMatches(line, query)) continue;
			found.push(line);
			if (found.length >= query.limit) return true;
		}
		return false;
	};
	const enough = () => ({ entries: found, next: found[found.length - 1].id });

	const memory = recentLog();
	const oldest = memory[0]?.id ?? Number.POSITIVE_INFINITY;
	if (take(memory, before)) return enough();

	const dir = logDir();
	if (!dir) return { entries: found, next: null };
	await flushLog();
	const until = Math.min(before, oldest);
	const from = now - LOG_KEEP_DAYS * DAY_MS;
	// An id is the time in microseconds, or a little over
	const newestFile = Number.isFinite(until) ? logFileOf(until / 1000) : "9";
	const names = (await readdir(dir).catch(() => [] as string[]))
		.filter((name) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(name) && name <= newestFile && name >= logFileOf(from))
		.sort()
		.reverse();
	const began = performance.now();
	for (const [i, name] of names.entries()) {
		if (signal?.aborted) break;
		const lines = parseLogFile(await readFile(join(dir, name), "utf8").catch(() => ""));
		if (take(lines.filter((line) => line.time >= from), until)) return enough();
		if (i < names.length - 1 && performance.now() - began > maxMs) {
			return { entries: found, next: Date.parse(name.slice(0, 10)) * 1000 };
		}
	}
	return { entries: found, next: null };
}

/** How many lines are in memory, and how many warnings and errors they stand for. */
export function logCounts() {
	const counts = { lines: 0, errors: 0, warnings: 0 };
	for (const entry of recentLog()) {
		counts.lines++;
		if (entry.level === "error") counts.errors += entry.count ?? 1;
		else if (entry.level === "warn") counts.warnings += entry.count ?? 1;
	}
	return counts;
}
