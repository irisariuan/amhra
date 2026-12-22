import { fstatSync, ftruncateSync, readSync, writeSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { LOG_KEEP_DAYS } from "../privacyPlan";
import { logger } from "./logger";

/**
 * The file launchd writes the supervisor's, the bot's and the dashboard's
 * console output to (scripts/deploy/com.amhra.bot.plist). Nothing else ever
 * shortens it, and the privacy policy's 30 days hold for it too.
 */

const DAY_MS = 24 * 60 * 60_000;
const PIECE = 256 * 1024;
/** A stamp is at the start of its line, after a colour code at most. */
const HEAD = 80;

/** Where the plist sends the output, unless AMHRA_CONSOLE_LOG says it was changed. */
export function consoleFile() {
	return process.env.AMHRA_CONSOLE_LOG || join(homedir(), ".amhra", "bot.log");
}

/**
 * When a line was printed, or null if it does not say: the bot's own
 * (`2026-12-22 09:21:30 INFO`, by this machine's clock), the supervisor's
 * (`[deploy 2026-12-22T09:21:30.000Z]`), and the bot's from before it had
 * levels (`T1797931408870`).
 */
export function printedAt(line: string): number | null {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: colour codes start with one
	const text = line.replace(/\u001b\[[0-9;]*m/g, "");
	const old = /^T(\d{13})\b/.exec(text);
	if (old) return Number(old[1]);
	const deploy = /^\[deploy (\d{4}-\d\d-\d\dT[\d:.]+Z)\]/.exec(text);
	const own = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) (?:DEBUG|INFO|WARN|ERROR)\b/.exec(text);
	const time = deploy ? Date.parse(deploy[1]) : own ? Date.parse(`${own[1]}T${own[2]}`) : Number.NaN;
	return Number.isNaN(time) ? null : time;
}

interface Part {
	from: number;
	to: number;
}

/**
 * The parts of the file worth keeping, in order. Each line that says when it
 * was printed is kept or not by that; what the dashboard and the build tools
 * print has no time, and goes the way of the line before it. Every line is
 * looked at, not only the first ones: a trim that was cut short leaves new
 * lines in front of old ones. The last part has no end, for what is added
 * after this looked.
 */
async function partsToKeep(file: FileHandle, since: number, now: number): Promise<Part[]> {
	const piece = Buffer.allocUnsafe(PIECE);
	const parts: Part[] = [];
	let keeping = true;
	let partStart = 0;
	let lineStart = 0;
	let head = "";
	let at = 0;
	const endLine = () => {
		const time = printedAt(head);
		// Later than now is a line that only looks like one of ours
		if (time !== null && time <= now + DAY_MS && time >= since !== keeping) {
			if (keeping && lineStart > partStart) parts.push({ from: partStart, to: lineStart });
			keeping = !keeping;
			partStart = lineStart;
		}
		head = "";
	};
	while (true) {
		const { bytesRead } = await file.read(piece, 0, PIECE, at);
		if (!bytesRead) break;
		const read = piece.subarray(0, bytesRead);
		let from = 0;
		while (from < bytesRead) {
			const newline = read.indexOf(10, from);
			const end = newline === -1 ? bytesRead : newline;
			if (head.length < HEAD) head += read.toString("latin1", from, Math.min(end, from + HEAD - head.length));
			if (newline === -1) break;
			endLine();
			from = newline + 1;
			lineStart = at + from;
		}
		at += bytesRead;
	}
	if (head) endLine();
	parts.push({ from: keeping ? partStart : at, to: Number.POSITIVE_INFINITY });
	return parts;
}

/** Whether this process prints to the file: one bot does, and one in a terminal beside it does not. */
async function isOurOutput(file: FileHandle) {
	try {
		const its = await file.stat({ bigint: true });
		const ours = fstatSync(1, { bigint: true });
		return its.dev === ours.dev && its.ino === ours.ino;
	} catch {
		return false;
	}
}

/**
 * Drops what was printed more than `keepDays` ago. The file stays the same one
 * and is shortened where it is, as launchd, the supervisor, the bot and the
 * dashboard all hold it open to add to; a new file in its place would never
 * get their lines. Returns whether anything was dropped.
 *
 * Two trims at once would undo each other, so with `onlyOurs` a process leaves
 * a file alone that it does not print to.
 */
export async function trimConsoleFile(path: string, now = Date.now(), keepDays = LOG_KEEP_DAYS, onlyOurs = false) {
	const file = await open(path, "r+");
	try {
		if (!(await file.stat()).isFile()) return false;
		if (onlyOurs && !(await isOurOutput(file))) return false;
		const parts = await partsToKeep(file, now - keepDays * DAY_MS, now);
		if (parts.length === 1 && parts[0].from === 0) return false;
		const piece = Buffer.allocUnsafe(PIECE);
		let at = 0;
		let moved = 0;
		for (const part of parts) {
			at = part.from;
			while (at < part.to) {
				const { bytesRead } = await file.read(piece, 0, Math.min(PIECE, part.to - at), at);
				if (!bytesRead) break;
				await file.write(piece, 0, bytesRead, moved);
				at += bytesRead;
				moved += bytesRead;
			}
		}
		// What was printed meanwhile, and the cut, in one go: the bot prints
		// nothing in between, so only another program's line could be lost
		const { fd } = file;
		while (true) {
			const read = readSync(fd, piece, 0, PIECE, at);
			if (!read) break;
			writeSync(fd, piece, 0, read, moved);
			at += read;
			moved += read;
		}
		// Shorter than what was read: somebody else cut it meanwhile
		if (fstatSync(fd).size < at) return false;
		ftruncateSync(fd, moved);
		return true;
	} finally {
		await file.close();
	}
}

const log = logger("data");
let warnedMissing = false;

/** Trims the console's file, if this bot has one. */
export async function sweepConsoleFile() {
	const named = Boolean(process.env.AMHRA_CONSOLE_LOG);
	const path = consoleFile();
	try {
		await trimConsoleFile(path, Date.now(), LOG_KEEP_DAYS, !named);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			log.warn("Could not trim the console's log file", { error });
		} else if (named && !warnedMissing) {
			// Without the setting there is none: run in a terminal, or by systemd
			warnedMissing = true;
			log.warn(`AMHRA_CONSOLE_LOG names a file that does not exist: ${path}`);
		}
	}
}
