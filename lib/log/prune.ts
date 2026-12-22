import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { forgetOldLines, logDir, logger } from "./logger";
import { LOG_KEEP_DAYS, logLineKeeper } from "../privacyPlan";

const log = logger("data");
const DAY_MS = 24 * 60 * 60_000;

/**
 * Whether a day's file (`2026-12-22.jsonl`) is past its keep. Counted from the
 * start of its day, so no line in it is ever kept longer than promised.
 */
export function dayIsOver(name: string, now: number, keepDays = LOG_KEEP_DAYS) {
	const day = /^(\d{4}-\d\d-\d\d)\.jsonl$/.exec(name)?.[1];
	return day !== undefined && Date.parse(day) + keepDays * DAY_MS <= now;
}

/**
 * Copy the lines of one log worth keeping to a new file, a piece at a time
 * so a huge log is never read whole, and put it in place of the log when
 * something was dropped. Returns whether it was trimmed.
 */
async function pruneLog(path: string, now: number, keepDays: number) {
	const keeps = logLineKeeper(now, keepDays);
	const temp = `${path}.prune`;
	const out = createWriteStream(temp, { encoding: "utf8" });
	let dropped = false;
	let rest = "";
	const put = async (line: string) => {
		if (!keeps(line)) {
			dropped = true;
			return;
		}
		if (!out.write(`${line}\n`)) await once(out, "drain");
	};
	try {
		for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
			const lines = (rest + chunk).split("\n");
			rest = lines.pop() ?? "";
			for (const line of lines) await put(line);
		}
		if (rest !== "") await put(rest);
		out.end();
		await once(out, "finish");
	} catch (error) {
		out.destroy();
		await unlink(temp).catch(() => {});
		throw error;
	}
	if (!dropped) {
		await unlink(temp);
		return false;
	}
	await rename(temp, path);
	return true;
}

let pruning = false;

/**
 * Delete logs older than `LOG_KEEP_DAYS` from data/log: each day's file as a
 * whole, and old lines out of the `.log` files the bot wrote before it kept a
 * file a day. Returns how many files were trimmed or deleted. A line appended between the read and
 * the swap would be lost; the sweep runs every six hours, so that is a rare,
 * small loss. A log that cannot be trimmed is skipped with a warning.
 */
export async function pruneLogs(now = Date.now(), keepDays = LOG_KEEP_DAYS) {
	forgetOldLines(now, keepDays);
	if (pruning) return 0;
	const dir = logDir();
	if (!dir) return 0;
	pruning = true;
	try {
		let names: string[];
		try {
			names = await readdir(dir);
		} catch {
			return 0;
		}
		let trimmed = 0;
		for (const name of names) {
			try {
				if (dayIsOver(name, now, keepDays)) {
					await unlink(join(dir, name));
					trimmed++;
					continue;
				}
				if (!name.endsWith(".log")) continue;
				if (await pruneLog(join(dir, name), now, keepDays)) trimmed++;
			} catch (error) {
				log.warn(`Could not trim old lines from log ${name}`, { error });
			}
		}
		return trimmed;
	} finally {
		pruning = false;
	}
}
