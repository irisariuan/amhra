/**
 * What one log line is, and the pure rules for making one: no files, no
 * Discord, so every part of the bot (and the tests) can use it.
 */

/**
 * - `error`: something the bot tried did not work and somebody may notice
 * - `warn`: it carried on another way, or something needs a look
 * - `info`: a thing that happened, once, worth knowing later
 * - `debug`: the steps in between; only kept with DETAIL_LOGGING
 */
export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Which part of the bot a line is about. The dashboard has a name for each. */
export const LOG_AREAS = [
	"bot",
	"commands",
	"player",
	"download",
	"voice",
	"assistant",
	"helpers",
	"dashboard",
	"update",
	"data",
] as const;
export type LogArea = (typeof LOG_AREAS)[number];

export interface LogEntry {
	/** Goes up with every line, across restarts too */
	id: number;
	/** When it happened, or first happened, in epoch milliseconds */
	time: number;
	level: LogLevel;
	area: LogArea;
	/** One line, no colours */
	message: string;
	/** The server it is about, where it is about one */
	guildId?: string;
	/** An error's stack, or the rest of a message of several lines */
	detail?: string;
	/** How often the same line came, when more than once */
	count?: number;
	/** When it last came, with `count` */
	lastTime?: number;
}

export interface LogContext {
	guild?: string | null;
	/** Its message goes on the line, its stack in the detail */
	error?: unknown;
	detail?: string;
}

const MAX_MESSAGE = 500;
const MAX_DETAIL = 4000;

// The colour codes chalk and the Rust programs write
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is what they are
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

function errorText(error: unknown): { message: string; stack?: string } {
	if (error instanceof Error) {
		const cause = error.cause === undefined ? "" : ` (${errorText(error.cause).message})`;
		return { message: `${error.message || error.name}${cause}`, stack: error.stack };
	}
	if (typeof error === "string") return { message: error };
	try {
		return { message: JSON.stringify(error) ?? String(error) };
	} catch {
		return { message: String(error) };
	}
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Puts a line together: one line of message, and everything longer in the detail. */
export function makeEntry(
	id: number,
	time: number,
	level: LogLevel,
	area: LogArea,
	text: string,
	context: LogContext = {},
): LogEntry {
	const failed = context.error === undefined ? undefined : errorText(context.error);
	const whole = (failed ? `${text}: ${failed.message}` : text).replace(ANSI, "").trim();
	const [first = "", ...rest] = whole.split(/\r?\n/);
	const message = cut(first.trim(), MAX_MESSAGE);
	const detail = [
		context.detail,
		// Cut or several lines long: the whole of it is still there to open
		rest.length || message !== first.trim() ? whole : undefined,
		failed?.stack,
	]
		.filter(Boolean)
		.join("\n")
		.replace(ANSI, "");
	return {
		id,
		time,
		level,
		area,
		message,
		...(context.guild ? { guildId: context.guild } : {}),
		...(detail ? { detail: cut(detail, MAX_DETAIL) } : {}),
	};
}

/** Lines with the same key say the same thing. */
export function repeatKey(entry: LogEntry) {
	return `${entry.level}|${entry.area}|${entry.guildId ?? ""}|${entry.message}`;
}

/** The line as it is printed on the console. */
export function consoleLine(entry: LogEntry) {
	const at = new Date(entry.time);
	const two = (n: number) => String(n).padStart(2, "0");
	const clock = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
	const where = entry.guildId ? ` [${entry.guildId}]` : "";
	return `${clock} ${entry.level.toUpperCase().padEnd(5)} ${entry.area.padEnd(9)} ${entry.message}${where}`;
}

/** The file a line goes in: one a day, by UTC. */
export function logFileOf(time: number) {
	return `${new Date(time).toISOString().slice(0, 10)}.jsonl`;
}

const isLevel = (value: unknown): value is LogLevel => LOG_LEVELS.includes(value as LogLevel);
const isArea = (value: unknown): value is LogArea => LOG_AREAS.includes(value as LogArea);

/**
 * Reads a day's file. A line that came again is written again with the same id
 * and a higher count, so the last one of each id is the one that holds. A line
 * cut short by a crash is passed over.
 */
export function parseLogFile(text: string): LogEntry[] {
	const entries = new Map<number, LogEntry>();
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			const entry = JSON.parse(line) as LogEntry;
			if (
				typeof entry?.id === "number" &&
				typeof entry.time === "number" &&
				typeof entry.message === "string" &&
				isLevel(entry.level) &&
				isArea(entry.area)
			) {
				entries.set(entry.id, entry);
			}
		} catch {}
	}
	return [...entries.values()].sort((a, b) => a.id - b.id);
}

/**
 * What a line from one of the Rust programs is: they write plain text to
 * stderr, some of it trouble, some about one server (`[guild id] …`).
 */
export function readProgramLine(line: string): { level: LogLevel; text: string; guild?: string } {
	const [, guild, rest] = /^\[(\d{15,21})\]\s*(.*)$/.exec(line.trim()) ?? [];
	const text = rest ?? line.trim();
	const trouble =
		/\b(error|failed|fails|cannot|could not|would not|unreadable|panicked|refused|dropped \d+|not answering|exited)\b| (?:is|are) off:/i.test(text);
	// What a program says about itself is rare; what it says per server is a running commentary
	return { level: trouble ? "warn" : guild ? "debug" : "info", text, ...(guild ? { guild } : {}) };
}
