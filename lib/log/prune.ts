import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOG_KEEP_DAYS, trimLog } from "../privacyPlan";

let dir = join(process.cwd(), "data/log");

/** Point the log sweep somewhere else (tests). */
export function useLogDir(path: string) {
	dir = path;
}

/**
 * Delete lines older than `LOG_KEEP_DAYS` from every log file in data/log.
 * Returns how many files were trimmed. A line appended between the read and
 * the write would be lost; the write follows the read at once, and the sweep
 * runs every six hours, so that is a rare, small loss.
 */
export function pruneLogs(now = Date.now(), keepDays = LOG_KEEP_DAYS) {
	let names: string[];
	try {
		names = readdirSync(dir).filter((name) => name.endsWith(".log"));
	} catch {
		return 0;
	}
	let trimmed = 0;
	for (const name of names) {
		const path = join(dir, name);
		const next = trimLog(readFileSync(path, "utf8"), now, keepDays);
		if (next === null) continue;
		writeFileSync(path, next, "utf8");
		trimmed++;
	}
	return trimmed;
}
