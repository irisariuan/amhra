import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { globalApp } from "../misc";
import { everyoneAllowing, everyoneRefusing } from "../privacyChoices";
import { clipOwner, clipsToDrop, keptNotes, PRIVACY_DEFAULTS, parseForgotten, WAKE_CLIP_KEEP_DAYS } from "../privacyPlan";
import { readSetting } from "../setting";
import { sendWakeClipUsers } from "./sidecar";
import { WAKE_CLIPS_DIR } from "./voiceSetting";

/**
 * The wake clips the sidecar saves, from the bot's side: telling it whose to
 * keep, deleting them when they are too old or their speaker changes their
 * mind, and counting them for `/privacy`.
 *
 * The sidecar keeps the clips of everyone `/privacy` allows: everyone who has
 * not turned voice clips off, as they are on by default. Someone who turns it off, or asks to be forgotten, has their
 * clips deleted here, and their id and the time written to `forgotten.txt`
 * beside them, so amhra-wake's ingest deletes the copies it already took of
 * clips from before then. Clips from after, should they turn it on again, are
 * theirs to keep.
 */

const NOTES = ["clips.tsv", "outcomes.tsv", "near-misses.tsv"];
/** The list amhra-wake reads: `<user id>\t<ms>` a line. */
export const FORGOTTEN_FILE = "forgotten.txt";
/** Added to the forgotten time, to cover clips the sidecar saves before it hears. */
const FORGET_MARGIN_MS = 5000;

let dir = join(process.cwd(), WAKE_CLIPS_DIR);

/** Point at another folder, for tests. */
export function useClipsDir(path: string) {
	dir = path;
}

function clipNames() {
	if (!existsSync(dir)) return [];
	return readdirSync(dir).filter((name) => clipOwner(name));
}

/** How many clips are kept of this person. */
export function clipsOf(userId: string) {
	return clipNames().filter((name) => clipOwner(name)?.userId === userId).length;
}

/** Delete these clips and the notes that name them. */
function remove(dropped: Set<string>) {
	if (!dropped.size) return 0;
	for (const name of dropped) rmSync(join(dir, name), { force: true });
	for (const note of NOTES) {
		const path = join(dir, note);
		if (!existsSync(path)) continue;
		const lines = readFileSync(path, "utf8").split("\n");
		const kept = keptNotes(lines, dropped);
		// The sidecar appends at any time: rewrite only when a line goes, and
		// swap the file in whole so an append never lands inside the rewrite.
		if (kept.length === lines.filter((line) => line.trim()).length) continue;
		writeFileSync(`${path}.tmp`, kept.length ? `${kept.join("\n")}\n` : "");
		renameSync(`${path}.tmp`, path);
	}
	return dropped.size;
}

/**
 * Delete every clip of this person, and note them as forgotten for
 * amhra-wake. Returns how many were deleted.
 */
export function forgetClips(userId: string, now = Date.now()) {
	const dropped = new Set(clipNames().filter((name) => clipOwner(name)?.userId === userId));
	const count = remove(dropped);
	try {
		if (existsSync(dir)) appendFileSync(join(dir, FORGOTTEN_FILE), `${userId}\t${now + FORGET_MARGIN_MS}\n`);
	} catch (error) {
		globalApp.warn(`Could not note ${userId} as forgotten for the wake clips: ${error}`);
	}
	return count;
}

/** How long the owner keeps clips: `VOICE_WAKE_CLIP_DAYS`, 0 for always. */
export function clipKeepDays(setting = readSetting()) {
	const days = setting.VOICE_WAKE_CLIP_DAYS;
	return typeof days === "number" && days >= 0 ? days : WAKE_CLIP_KEEP_DAYS;
}

/**
 * Delete clips past their keep, and any clip from before its speaker asked
 * for theirs to go that was being saved as they asked.
 * Returns how many were deleted.
 */
export function sweepClips(now = Date.now(), keepDays = clipKeepDays()) {
	const path = join(dir, FORGOTTEN_FILE);
	const forgotten = existsSync(path) ? parseForgotten(readFileSync(path, "utf8")) : new Map<string, number>();
	return remove(
		clipsToDrop(clipNames(), {
			now,
			keepDays,
			drop: (userId, at) => at <= (forgotten.get(userId) ?? Number.NEGATIVE_INFINITY),
		}),
	);
}

/**
 * Tell the sidecar whose clips to keep. On by default, that is everyone but
 * those who turned them off, since most people never choose; off by default,
 * only those who turned them on.
 */
export function syncClipConsent() {
	if (PRIVACY_DEFAULTS.wakeClips) sendWakeClipUsers(everyoneRefusing("wakeClips"), true);
	else sendWakeClipUsers(everyoneAllowing("wakeClips"), false);
}
