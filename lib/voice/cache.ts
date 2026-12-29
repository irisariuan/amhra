import { existsSync } from "node:fs";
import { open, readdir, readFile, stat, unlink, utimes } from "node:fs/promises";
import { logger } from "../log/logger";
import { readSetting } from "../setting";
import { type CacheFile, cachedSongs, parseCacheName, planCacheClear, planCacheReview } from "./cachePlan";

const log = logger("download");

/**
 * The song cache: one directory of `<id>.music` files, each with an optional
 * `<id>.idx` seek index, plus `<id>.temp.*` while a download is in flight.
 *
 * Everything that names a cache file goes through here, so the layout lives in
 * one place (the Rust fetcher and sidecar mirror it in `CachePaths`).
 *
 * There is no separate record of what was used when: a track's last use is the
 * mtime of its `.music` file, see {@link markUsed}.
 */

export const cacheDir = () => `${process.cwd()}/cache`;
export const musicPath = (id: string, dir = cacheDir()) => `${dir}/${id}.music`;
export const tempMusicPath = (id: string, dir = cacheDir()) =>
	`${dir}/${id}.temp.music`;
export const indexPath = (id: string, dir = cacheDir()) => `${dir}/${id}.idx`;

/** Whether the whole track is on disk */
export function isCached(id: string, dir = cacheDir()) {
	return existsSync(musicPath(id, dir));
}

/**
 * Record that a track was just used, so it is the last to be evicted.
 *
 * A track still downloading has no `.music` yet; that is fine, it gets a fresh
 * mtime when the download renames it into place.
 */
export async function markUsed(id: string, dir = cacheDir()) {
	const now = new Date();
	await utimes(musicPath(id, dir), now, now).catch(() => {});
}

/**
 * The size, in bytes, above which a track is streamed rather than cached, or
 * null when every track is cached.
 */
export function directStreamLimit(): number | null {
	const mb = readSetting().DIRECT_STREAM_OVER_MB;
	if (typeof mb !== "number" || !Number.isFinite(mb) || mb <= 0) return null;
	return Math.floor(mb * 1024 * 1024);
}

/** Sizes of tracks found to be too large to cache, by id */
const oversized = new Map<string, number>();
/** Bound on {@link oversized}; it only saves a repeat size check, so losing it is cheap */
const OVERSIZED_MAX = 1000;

/** Remember that a track is `bytes` long and was too large to cache */
export function markOversized(id: string, bytes: number) {
	oversized.delete(id);
	oversized.set(id, bytes);
	if (oversized.size > OVERSIZED_MAX) {
		const oldest = oversized.keys().next().value;
		if (oldest !== undefined) oversized.delete(oldest);
	}
}

/**
 * Forget that a track was too large, once a download of it is allowed to go
 * ahead again (the limit was raised or cleared). Otherwise its partial file
 * would be ignored and the track downloaded a second time to stream it.
 */
export function clearOversized(id: string) {
	oversized.delete(id);
}

/** The size a track was found to be when it was too large to cache, if it was */
export function oversizedBytes(id: string) {
	return oversized.get(id) ?? null;
}

/**
 * Whether a track should be streamed straight into voice instead of cached:
 * it is known to be over the current limit and is not already on disk.
 *
 * Checked against the limit as it is now, so raising or clearing the setting
 * takes effect without a restart.
 */
export function streamsDirect(id: string, dir = cacheDir()) {
	const bytes = oversized.get(id);
	if (bytes === undefined) return false;
	const limit = directStreamLimit();
	return limit !== null && bytes > limit && !isCached(id, dir);
}

/** Thrown when a download is refused because the track is over the limit */
export class TooLargeToCacheError extends Error {
	constructor(
		readonly id: string,
		readonly bytes: number,
		readonly limit: number,
	) {
		super(`${id} is ${bytes} bytes, over the ${limit} byte cache limit`);
		this.name = "TooLargeToCacheError";
	}
}

/** Delete a track and its index, e.g. after a download that cannot be trusted */
export async function dropCached(id: string, dir = cacheDir()) {
	await Promise.all([
		unlink(musicPath(id, dir)).catch(() => {}),
		unlink(indexPath(id, dir)).catch(() => {}),
	]);
}

/** The first bytes of any WebM file */
const WEBM_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

/**
 * Delete the songs the Rust voice cannot play. It takes WebM only; older
 * versions also cached other kinds of audio, as they came. Played again, such
 * a song is downloaded anew, and converted on the way.
 */
export async function dropUnplayable(dir = cacheDir()) {
	let dropped = 0;
	for (const { name } of await listCache(dir)) {
		const file = parseCacheName(name);
		if (file?.kind !== "music") continue;
		const handle = await open(`${dir}/${name}`).catch(() => null);
		if (!handle) continue;
		const head = Buffer.alloc(WEBM_MAGIC.length);
		const read = await handle.read(head, 0, head.length, 0).catch(() => null);
		await handle.close();
		// A file that could not be read says nothing about what is in it
		if (!read || head.equals(WEBM_MAGIC)) continue;
		await dropCached(file.id, dir);
		dropped++;
	}
	if (dropped) log.info(`Song cache: removed ${dropped} songs in a format only older versions could play`);
	return dropped;
}

async function listCache(dir: string): Promise<CacheFile[]> {
	const names = await readdir(dir).catch(() => [] as string[]);
	const files = await Promise.all(
		names.map((name) =>
			// A file can be removed between the listing and the stat
			stat(`${dir}/${name}`).then(
				(info) => ({ name, size: info.size, mtimeMs: info.mtimeMs }),
				() => null,
			),
		),
	);
	return files.filter((file) => file !== null);
}

export async function getFolderSize(dir = cacheDir()) {
	let total = 0;
	for (const file of await listCache(dir)) total += file.size;
	return total;
}

/** The songs in the cache, the last used first */
export async function listSongs(dir = cacheDir()) {
	return cachedSongs(await listCache(dir));
}

/**
 * Delete every song but those in `keep`. Says how many went, and how much room
 * that made. `keep` is asked once the folder is listed, right before deleting:
 * listing a big cache takes a while, and a song may start in the meantime.
 */
export async function clearCache(keep: () => Iterable<string>, dir = cacheDir()) {
	const files = await listCache(dir);
	const sizes = new Map(files.map((file) => [file.name, file.size]));
	let songs = 0;
	let freedBytes = 0;
	let failed = 0;
	await Promise.all(
		planCacheClear(files, keep(), Date.now()).map((name) =>
			unlink(`${dir}/${name}`).then(
				() => {
					if (parseCacheName(name)?.kind === "music") songs++;
					freedBytes += sizes.get(name) ?? 0;
				},
				// Gone already is as good as deleted
				(error: NodeJS.ErrnoException) => {
					if (error.code !== "ENOENT") failed++;
				},
			),
		),
	);
	return { songs, freedBytes, failed };
}

async function review(activeIds: string[], dir: string, maxBytes: number) {
	const plan = planCacheReview(await listCache(dir), {
		maxBytes,
		now: Date.now(),
		activeIds,
	});
	if (!plan.remove.length) return plan;
	await Promise.all(
		plan.remove.map((name) => unlink(`${dir}/${name}`).catch(() => {})),
	);
	const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
	log.info(`Song cache: removed ${plan.remove.length} files, freed ${mb(plan.freedBytes)} of ${mb(plan.totalBytes)} MB (limit ${mb(maxBytes)} MB)`);
	return plan;
}

let reviewing: Promise<unknown> = Promise.resolve();

/**
 * Clear out what downloads left behind and, when the cache is over
 * `MAX_CACHE_IN_GB`, evict the least recently used tracks until it fits. Unset,
 * the cache has no limit.
 *
 * `activeIds` are the tracks being downloaded right now; they and anything used
 * in the last few minutes are left alone. Reviews run one at a time, so two
 * finishing downloads cannot both act on the same stale listing.
 */
export function reviewCaches(
	activeIds: Iterable<string> = [],
	dir = cacheDir(),
	maxBytes = (readSetting().MAX_CACHE_IN_GB || Number.POSITIVE_INFINITY) * 1024 * 1024 * 1024,
) {
	const ids = [...activeIds];
	const run = reviewing.then(() => review(ids, dir, maxBytes));
	reviewing = run.catch((error) => {
		log.warn("Could not tidy the song cache", { error });
	});
	return run;
}

/**
 * Carry over the last-used times from `data/lastUsed.record`, the side file
 * older versions kept, then delete it. Runs once; a no-op afterwards.
 */
export async function migrateLastUsedRecord(
	record = `${process.cwd()}/data/lastUsed.record`,
	dir = cacheDir(),
) {
	const content = await readFile(record, "utf8").catch(() => null);
	if (content === null) return;
	for (const line of content.split("\n")) {
		const [id, lastUsed] = line.split("=");
		const time = Number(lastUsed);
		if (!id || !Number.isFinite(time) || time <= 0) continue;
		const date = new Date(time);
		await utimes(musicPath(id, dir), date, date).catch(() => {});
	}
	await unlink(record).catch(() => {});
}
