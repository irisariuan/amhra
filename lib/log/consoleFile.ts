import { fstatSync, ftruncateSync, readSync, writeSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { LOG_KEEP_DAYS } from "../privacyPlan";

/**
 * The file launchd writes the supervisor's, the bot's and the dashboard's
 * console output to (scripts/deploy/com.amhra.bot.plist). Nothing else ever
 * shortens it, and the privacy policy's 30 days hold for it too.
 */

const DAY_MS = 24 * 60 * 60_000;
const PIECE = 256 * 1024;
/** A stamp is at the start of its line, after a colour code at most. */
const HEAD = 80;

export function consoleFile() {
	return process.env.AMHRA_CONSOLE_LOG ?? join(process.env.AMHRA_DEPLOY_HOME ?? join(homedir(), ".amhra"), "bot.log");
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

/**
 * Where the part worth keeping starts: the first line that says it was printed
 * after `since`. What the dashboard and the build tools print has no time, so
 * it goes with the lines before it. Without any time in the file there is no
 * telling, and it is left alone; with only old ones, all of it goes.
 */
async function keepFrom(file: FileHandle, since: number, now: number): Promise<number> {
	const piece = Buffer.allocUnsafe(PIECE);
	let dated = false;
	let lineStart = 0;
	let head = "";
	let at = 0;
	const isKept = () => {
		const time = printedAt(head);
		// Later than now is a line that only looks like one of ours
		if (time === null || time > now + DAY_MS) return false;
		dated = true;
		return time >= since;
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
			if (isKept()) return lineStart;
			head = "";
			from = newline + 1;
			lineStart = at + from;
		}
		at += bytesRead;
	}
	if (head && isKept()) return lineStart;
	return dated ? at : 0;
}

/**
 * Drops what was printed more than `keepDays` ago. The file stays the same one
 * and is shortened where it is, as launchd, the supervisor, the bot and the
 * dashboard all hold it open to add to; a new file in its place would never
 * get their lines. Returns whether anything was dropped.
 */
export async function trimConsoleFile(path = consoleFile(), now = Date.now(), keepDays = LOG_KEEP_DAYS) {
	let file: FileHandle;
	try {
		file = await open(path, "r+");
	} catch (error) {
		// Run in a terminal, or by systemd
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	try {
		if (!(await file.stat()).isFile()) return false;
		const start = await keepFrom(file, now - keepDays * DAY_MS, now);
		if (!start) return false;
		const piece = Buffer.allocUnsafe(PIECE);
		let moved = 0;
		while (true) {
			const { bytesRead } = await file.read(piece, 0, PIECE, start + moved);
			if (!bytesRead) break;
			await file.write(piece, 0, bytesRead, moved);
			moved += bytesRead;
		}
		// What was printed meanwhile, and the cut, in one go: the bot prints
		// nothing in between, so only another program's line could be lost
		const { fd } = file;
		while (fstatSync(fd).size > start + moved) {
			const read = readSync(fd, piece, 0, PIECE, start + moved);
			if (!read) break;
			writeSync(fd, piece, 0, read, moved);
			moved += read;
		}
		ftruncateSync(fd, moved);
		return true;
	} finally {
		await file.close();
	}
}
