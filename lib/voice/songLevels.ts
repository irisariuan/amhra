import { execFile } from "node:child_process";
import { logger } from "../log/logger";
import { Memo } from "../memo";
import { cacheDir, isCached } from "./cache";
import { sidecarBin } from "./sidecar";

const log = logger("player");

/**
 * How strong the bass, middle and high sounds of a cached song are over time,
 * for the glow on the dashboard. The Rust program that plays songs works them
 * out (rust/amhra-voice/src/levels.rs), five minutes of song at a time, in a
 * run of its own: playback is not held up, whichever program does the playing.
 */

/** As in levels.rs. */
export const LEVEL_PART_MS = 5 * 60 * 1000;
export const LEVEL_STEP_MS = 40;

const TIMEOUT_MS = 20_000;
/** A part is about 22 KB. */
const parts = new Memo<string, Buffer>(60 * 60 * 1000, 40);
/** What just failed is not tried again at once, however often it is asked for. */
const failed = new Memo<string, true>(60 * 1000, 100);
/** A song may be a little longer than YouTube says. */
const SPARE_SEC = 10;

/**
 * Three bytes a step, bass, middle and high, 0 for silence to 255. Empty past
 * the end; null for a song that is not on disk whole, or without the program.
 * `lengthSec` is 0 where it is not known.
 */
export async function songLevels(videoId: string, part: number, lengthSec = 0, dir = cacheDir(), binary = sidecarBin): Promise<Buffer | null> {
	if (!isCached(videoId, dir) || !binary.available()) return null;
	// No need to run it to know
	if (lengthSec && (part * LEVEL_PART_MS) / 1000 >= lengthSec + SPARE_SEC) return Buffer.alloc(0);
	const key = `${videoId}:${part}`;
	if (failed.peek(key)) return null;
	try {
		return await parts.get(key, () => run(binary.path(), dir, videoId, part));
	} catch (error) {
		failed.set(key, true);
		log.warn(`Could not work out how strong the sounds of ${videoId} are`, { error });
		return null;
	}
}

function run(path: string, dir: string, videoId: string, part: number) {
	return new Promise<Buffer>((resolve, reject) => {
		const child = execFile(
			path,
			["--cache-dir", dir, "--levels", videoId, "--part", String(part)],
			{ encoding: "buffer", timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 },
			(error, stdout) => (error ? reject(error) : resolve(stdout)),
		);
		// A program from before it could do this would wait for orders instead
		child.stdin?.end();
	});
}
