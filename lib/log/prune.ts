import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { globalApp } from "../misc";
import { LOG_KEEP_DAYS, logLineKeeper } from "../privacyPlan";

const DEFAULT_DIR = join(process.cwd(), "data/log");
let dir = DEFAULT_DIR;

/** Point the log sweep somewhere else (tests); no path puts it back. */
export function useLogDir(path = DEFAULT_DIR) {
	dir = path;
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
 * Delete lines older than `LOG_KEEP_DAYS` from every log file in data/log.
 * Returns how many files were trimmed. A line appended between the read and
 * the swap would be lost; the sweep runs every six hours, so that is a rare,
 * small loss. A log that cannot be trimmed is skipped with a warning.
 */
export async function pruneLogs(now = Date.now(), keepDays = LOG_KEEP_DAYS) {
	if (pruning) return 0;
	pruning = true;
	try {
		let names: string[];
		try {
			names = (await readdir(dir)).filter((name) => name.endsWith(".log"));
		} catch {
			return 0;
		}
		let trimmed = 0;
		for (const name of names) {
			try {
				if (await pruneLog(join(dir, name), now, keepDays)) trimmed++;
			} catch (error) {
				globalApp.warn(`Could not trim old lines from log ${name}: ${error}`);
			}
		}
		return trimmed;
	} finally {
		pruning = false;
	}
}
