import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import chalk from "chalk";
import {
	consoleLine,
	type LogArea,
	type LogContext,
	type LogEntry,
	type LogLevel,
	logFileOf,
	makeEntry,
	parseLogFile,
	readProgramLine,
	repeatKey,
} from "./entry";

/**
 * The bot's one log. Every line goes to the console, to a file a day in
 * data/log (JSON lines, deleted after LOG_KEEP_DAYS by prune.ts) and to
 * memory, from where the dashboard shows it (lib/server/stream.ts).
 *
 *     const log = logger("player");
 *     log.info("Playing Song", { guild: player.guildId });
 *     log.error("Could not start the song", { guild, error });
 */

const DEFAULT_DIR = join(process.cwd(), "data/log");
/** Lines kept in memory when QUEUE_SIZE sets no limit. */
export const DEFAULT_LOG_SIZE = 2000;
/** The same line again within this long counts up the first one. */
export const REPEAT_MS = 60_000;
const FLUSH_MS = 500;
const HOUR_MS = 60 * 60_000;

// Tests write no files unless they name a folder of their own
let dir: string | null = process.env.NODE_ENV === "test" ? null : DEFAULT_DIR;
let options: { detail: () => boolean; size: () => number } = { detail: () => false, size: () => 0 };

export function logDir() {
	return dir;
}

/** Keep the files somewhere else (tests); no path puts it back. */
export function useLogDir(path: string | null = DEFAULT_DIR) {
	dir = path;
}

/** Read each time, so a change from the dashboard applies at once. */
export function configureLog(next: Partial<typeof options>) {
	options = { ...options, ...next };
}

const changes = new EventEmitter<{ entry: [LogEntry] }>().setMaxListeners(0);
let entries: LogEntry[] = [];
let lastId = 0;
/** The line each repeat counts up, by what it says. */
const recent = new Map<string, LogEntry>();
/** Warnings and errors by the hour, so the day's count outlives the lines in memory. */
const hours = new Map<number, { errors: number; warnings: number }>();

function tally(level: LogLevel, time: number, times = 1) {
	if (level !== "error" && level !== "warn") return;
	const hour = Math.floor(time / HOUR_MS);
	const counted = hours.get(hour) ?? { errors: 0, warnings: 0 };
	if (level === "error") counted.errors += times;
	else counted.warnings += times;
	hours.set(hour, counted);
	for (const old of hours.keys()) if (old < hour - 48) hours.delete(old);
}

/** How many errors and warnings the last 24 hours had, to the hour. */
export function troubleSince(now = Date.now()) {
	const from = Math.floor(now / HOUR_MS) - 23;
	let errors = 0;
	let warnings = 0;
	for (const [hour, counted] of hours) {
		if (hour < from) continue;
		errors += counted.errors;
		warnings += counted.warnings;
	}
	return { errors, warnings };
}

function trim() {
	const size = options.size() > 0 ? options.size() : DEFAULT_LOG_SIZE;
	if (entries.length > size) entries = entries.slice(-size);
}

// ---- Files ----

/** Waiting to be written, by id: a line counted up while it waits is written once. */
let waiting = new Map<number, LogEntry>();
let flushTimer: NodeJS.Timeout | null = null;
let writing: Promise<void> = Promise.resolve();
let writeFailed = false;

function takeWaiting() {
	const files = new Map<string, string>();
	for (const entry of waiting.values()) {
		const name = logFileOf(entry.time);
		files.set(name, `${files.get(name) ?? ""}${JSON.stringify(entry)}\n`);
	}
	waiting = new Map();
	return files;
}

/** Writes what is waiting; resolves once it is on disk. */
export function flushLog(): Promise<void> {
	if (flushTimer) clearTimeout(flushTimer);
	flushTimer = null;
	writing = writing.then(async () => {
		const to = dir;
		if (!to) return waiting.clear();
		const files = takeWaiting();
		if (!files.size) return;
		try {
			await mkdir(to, { recursive: true });
			for (const [name, text] of files) await appendFile(join(to, name), text, "utf8");
			writeFailed = false;
		} catch (error) {
			// Said once, on the console only: the log cannot log this
			if (!writeFailed) console.error(`Could not write the log files: ${error}`);
			writeFailed = true;
		}
	});
	return writing;
}

// The last lines before the bot goes down are the ones that say why
process.on("exit", () => {
	if (!dir || !waiting.size) return;
	try {
		mkdirSync(dir, { recursive: true });
		for (const [name, text] of takeWaiting()) appendFileSync(join(dir, name), text, "utf8");
	} catch {}
});

function save(entry: LogEntry) {
	if (!dir) return;
	waiting.set(entry.id, entry);
	flushTimer ??= setTimeout(() => void flushLog(), FLUSH_MS).unref();
}

/** Fills memory from the files, so the dashboard's log carries on over a restart. */
export async function loadLog(now = Date.now()) {
	const from = dir;
	if (!from) return;
	const size = options.size() > 0 ? options.size() : DEFAULT_LOG_SIZE;
	const names = (await readdir(from).catch(() => [] as string[]))
		.filter((name) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(name))
		.sort()
		.reverse();
	const yesterday = logFileOf(now - 24 * HOUR_MS);
	let loaded: LogEntry[] = [];
	for (const name of names) {
		// The last day's errors are counted however many lines that takes
		if (loaded.length >= size && name < yesterday) break;
		loaded = [...parseLogFile(await readFile(join(from, name), "utf8").catch(() => "")), ...loaded];
	}
	// Lines logged while the files were read may be in both
	const known = new Set(entries.map((entry) => entry.id));
	loaded = loaded.filter((entry) => !known.has(entry.id));
	for (const entry of loaded) tally(entry.level, entry.lastTime ?? entry.time, entry.count);
	entries = [...loaded, ...entries].sort((a, b) => a.id - b.id);
	lastId = Math.max(lastId, entries.at(-1)?.id ?? 0);
	trim();
}

// ---- Logging ----

const PAINT: Record<LogLevel, (text: string) => string> = {
	debug: chalk.gray,
	info: (text) => text,
	warn: chalk.yellow,
	error: chalk.red,
};

function write(level: LogLevel, area: LogArea, text: string, context?: LogContext) {
	if (level === "debug" && !options.detail()) return;
	const time = Date.now();
	// By the clock, so ids go on rising after a restart
	const id = Math.max(lastId + 1, time * 1000);
	const entry = makeEntry(id, time, level, area, text, context);
	tally(level, time);

	const key = repeatKey(entry);
	const before = recent.get(key);
	if (before && time - before.time < REPEAT_MS) {
		before.count = (before.count ?? 1) + 1;
		before.lastTime = time;
		if (entry.detail) before.detail = entry.detail;
		save(before);
		changes.emit("entry", before);
		return;
	}
	for (const [old, seen] of recent) if (time - seen.time >= REPEAT_MS) recent.delete(old);
	recent.set(key, entry);

	lastId = id;
	entries.push(entry);
	trim();
	save(entry);
	const line = PAINT[level](consoleLine(entry));
	if (level === "error") console.error(entry.detail ? `${line}\n${chalk.gray(entry.detail)}` : line);
	else console.log(line);
	changes.emit("entry", entry);
}

export interface Logger {
	debug(text: string, context?: LogContext): void;
	info(text: string, context?: LogContext): void;
	warn(text: string, context?: LogContext): void;
	error(text: string, context?: LogContext): void;
	/** Any level, for one worked out as it runs */
	at(level: LogLevel, text: string, context?: LogContext): void;
}

/** The log, for one part of the bot. */
export function logger(area: LogArea): Logger {
	return {
		debug: (text, context) => write("debug", area, text, context),
		info: (text, context) => write("info", area, text, context),
		warn: (text, context) => write("warn", area, text, context),
		error: (text, context) => write("error", area, text, context),
		at: (level, text, context) => write(level, area, text, context),
	};
}

/** The lines in memory, oldest first. */
export function recentLog(): readonly LogEntry[] {
	return entries;
}

/** Hears each new line, and each one counted up again. Returns how to stop. */
export function onLog(listener: (entry: LogEntry) => void) {
	changes.on("entry", listener);
	return () => void changes.off("entry", listener);
}

/** Forgets everything in memory (tests). */
export function resetLog() {
	entries = [];
	lastId = 0;
	recent.clear();
	hours.clear();
	waiting.clear();
}

/** Passes on what one of the Rust programs wrote to stderr, at the level it deserves. */
export function relayProgramLine(log: Logger, line: string) {
	const { level, text, guild } = readProgramLine(line);
	log.at(level, text, { guild });
}
