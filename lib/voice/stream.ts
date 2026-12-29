import { getYouTubeVideoId, cachedVideoDetails } from "../youtube";
import { logger } from "../log/logger";
import {
	TooLargeToCacheError,
	clearOversized,
	dropUnplayable,
	isCached,
	oversizedBytes,
	streamsDirect,
	markUsed,
	migrateLastUsedRecord,
	reviewCaches,
} from "./cache";
import { killNativeFetches, nativeFetchingIds, nativeFetch } from "./nativeFetch";
import { nativeNoCache } from "./native";
import { stopIntentServer } from "./intentServer";
import { stopSidecar } from "./sidecar";
import { stopFleet } from "../fleet/fleet";

const log = logger("download");

// Nothing is downloading yet, so this also clears what a run that did not shut
// down cleanly left behind
migrateLastUsedRecord()
	.then(() => dropUnplayable())
	.then(() => reviewCaches())
	.catch(() => {});

/** Every track with a download behind it, which a cache review must leave alone */
export function activeIds() {
	return nativeFetchingIds();
}

export async function closeAllStreams() {
	log.debug("Closing all streams");
	killNativeFetches();
	// The sidecar is a child process: without this it survives the bot and
	// keeps holding its voice connections open.
	stopSidecar();
	// The helpers' process too, which takes their sidecars down with it.
	stopFleet();
	// Started detached, so it too would outlive the bot.
	stopIntentServer();
	log.debug("All streams closed");
}

process.on("beforeExit", async (code) => {
	if (code === 64) return;
	log.info("Shutting down");
	await closeAllStreams();
	process.exit(64);
});
// SIGTERM is what launchd and systemd send to stop the bot.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, async () => {
		log.info("Shutting down");
		await closeAllStreams();
		process.exit(64);
	});
}

/**
 * Have a song in the cache by the time it plays. `background` is a queue-ahead
 * prefetch nobody listens to yet: if it turns out too large to cache before a
 * player joins it, the download is stopped.
 */
export async function prefetch(url: string, force = false, background = false) {
	const id = getYouTubeVideoId(url);
	if (!id) throw new Error(`Invalid YouTube video URL: ${url}`);
	if (isCached(id) && !force) {
		log.debug(`Cache hit: ${id}, skipping prefetch`);
		return;
	}

	// With caching off, the sidecar downloads each track when it is armed or
	// played; filling the cache ahead of it would be the one thing asked not
	// to happen.
	if (nativeNoCache()) return;
	// Never whole, so never cached
	if (cachedVideoDetails(url)?.live) return;
	// Too large to cache: it is streamed when it plays, and not before.
	if (streamsDirect(id) && !force) return;

	// The fetcher does its own de-duplication and writes straight to the
	// cache, so a prefetch is only a nudge.
	nativeFetch(id, force, background).then(
		() => markUsed(id).then(() => reviewCaches(activeIds())),
		() => {},
	);
}

/**
 * Download a cached track again, in place of the copy on disk, and wait for it.
 * The old copy stays until the new one is whole, so a refused download costs
 * nothing.
 *
 * `off` when nothing is cached at the moment, `too-large` when the track is
 * over the size limit now. Not for a track that is downloading or playing.
 */
export async function refetch(id: string): Promise<"done" | "off" | "too-large"> {
	if (nativeNoCache()) return "off";
	// Whatever it was before, this download finds out
	clearOversized(id);
	try {
		await nativeFetch(id, true, true);
		await markUsed(id);
		await reviewCaches(activeIds());
	} catch (error) {
		if (!(error instanceof TooLargeToCacheError)) throw error;
	}
	return oversizedBytes(id) === null ? "done" : "too-large";
}
