import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { LOG_KEEP_DAYS } from "../privacyPlan";
import { type LogArea, type LogEntry, type LogLevel, logFileOf, parseLogLines } from "./entry";
import { flushLog, logDir, recentLog } from "./logger";

const DAY_MS = 24 * 60 * 60_000;
/** A search that finds little stops here and says where to go on, so none holds the bot up for long. */
const MAX_MS = 1500;
/** Lines of a file gone through before everything else gets its turn. */
const LINES_AT_ONCE = 1000;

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

/** What a search found. `next` goes in `before` for the lines after these; null once there are no more. */
export interface LogPart {
	/** Newest first */
	entries: LogEntry[];
	next: number | null;
	/** About where the log begins, as an id, to tell how far that is */
	oldest: number | null;
}

/** Lets everything else that waits have its turn. */
const giveWay = () => new Promise<void>((resolve) => setImmediate(resolve));

let lastRead: Promise<unknown> = Promise.resolve();
/**
 * One search at a time reads the files. Several at once would always have one
 * more file ready to go through, and nothing else would get its turn: music is
 * sent from this same process.
 */
function inTurn<T>(read: () => Promise<T>): Promise<T> {
	const mine = lastRead.then(read);
	lastRead = mine.catch(() => {});
	return mine;
}

/**
 * Lines of the log, newest first: from memory, and past that from the files of
 * the last 30 days, a day at a time and only as far back as it takes.
 */
export async function searchLog(
	query: LogQuery,
	{ signal, now = Date.now(), maxMs = MAX_MS }: { signal?: AbortSignal; now?: number; maxMs?: number } = {},
): Promise<LogPart> {
	const dir = logDir();
	const from = now - LOG_KEEP_DAYS * DAY_MS;
	// Not those of days to come, from when the clock was wrong
	const files = (dir ? await readdir(dir).catch(() => [] as string[]) : [])
		.filter((name) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(name) && name >= logFileOf(from) && name <= logFileOf(now))
		.sort()
		.reverse();

	const memory = recentLog();
	const inMemory = memory[0]?.id ?? Number.POSITIVE_INFINITY;
	const firstFile = files.at(-1);
	// An id is the time in microseconds, or a little over
	const firstDay = firstFile ? Math.max(Date.parse(firstFile.slice(0, 10)), from) * 1000 : Number.POSITIVE_INFINITY;
	const oldest = Math.min(firstDay, inMemory);
	const part = (entries: LogEntry[], next: number | null): LogPart => ({ entries, next, oldest: Number.isFinite(oldest) ? oldest : null });

	const before = query.before ?? Number.POSITIVE_INFINITY;
	const found: LogEntry[] = [];
	for (let i = memory.length - 1; i >= 0; i--) {
		if (memory[i].id >= before || !logMatches(memory[i], query)) continue;
		found.push(memory[i]);
		if (found.length >= query.limit) return part(found, memory[i].id);
	}
	if (!dir) return part(found, null);

	return inTurn(async () => {
		if (signal?.aborted) return part(found, null);
		await flushLog();
		const until = Math.min(before, inMemory);
		const newest = Number.isFinite(until) ? logFileOf((until - 1) / 1000) : "9";
		const began = performance.now();
		// The furthest back it has looked
		let reached = until;
		for (const name of files) {
			if (name > newest) continue;
			// A part that got no further than the last one would never end
			if (reached < until && performance.now() - began > maxMs) return part(found, reached);
			const matching = new Map<number, LogEntry>();
			const lines = (await readFile(join(dir, name), "utf8").catch(() => "")).split("\n");
			for (let i = 0; i < lines.length; i += LINES_AT_ONCE) {
				await giveWay();
				if (signal?.aborted) return part(found, null);
				for (const [id, line] of parseLogLines(lines.slice(i, i + LINES_AT_ONCE))) {
					if (id >= until || line.time < from) continue;
					reached = Math.min(reached, id);
					// The last one of an id holds: it was counted up
					if (logMatches(line, query)) matching.set(id, line);
				}
			}
			for (const line of [...matching.values()].sort((a, b) => b.id - a.id)) {
				found.push(line);
				if (found.length >= query.limit) return part(found, line.id);
			}
		}
		return part(found, null);
	});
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
