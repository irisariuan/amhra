import type { Express, Response } from "express";
import type { CustomAudioPlayer, CustomClient } from "../custom";
import { Permission } from "../db/account";
import { helperPlayers } from "../fleet/players";
import { logger } from "../log/logger";
import { readSetting } from "../setting";
import { clearCache, dropCached, isCached, listSongs } from "../voice/cache";
import { titlesPlayed } from "../voice/listenHistory";
import { allExtraQueues } from "../voice/queues";
import { activeIds, refetch } from "../voice/stream";
import { cachedVideoTitle, getYouTubeVideoId } from "../youtube";
import { auth, getRequestAccount } from "./auth";
import { forgetCacheSize } from "./status";

const log = logger("dashboard");

/**
 * The song cache, for the dashboard's admin Overview: what is in it, and
 * deleting or downloading again one song or clearing it. Only songs: the
 * folder's other contents (the browser's profile, the guest cookies) are
 * neither shown nor touched.
 *
 * A song that is playing, or up next, is left alone: the voice process may
 * open its file again at any moment, after a stall or a jump.
 */

/** So long a download is waited for; a proxy before the bot may give up at 100 s */
const WAIT_MS = 60_000;

/** One song as the dashboard shows it. */
export interface CachedSongView {
	id: string;
	/** Null when the bot has not come across it lately; the dashboard then looks it up */
	title: string | null;
	bytes: number;
	usedAt: number;
	/** `in-use` is playing, about to, or up next */
	state: "idle" | "in-use" | "downloading";
}

/** The ids of the songs that are playing, loading or up next, on every bot */
export function songsInUse(client: CustomClient): Set<string> {
	const ids = new Set<string>();
	const add = (url: string | undefined) => {
		const id = url && getYouTubeVideoId(url);
		if (id) ids.add(id);
	};
	const players: CustomAudioPlayer[] = [...client.player.values(), ...helperPlayers.values(), ...allExtraQueues()];
	for (const player of players) {
		if (player.isPlaying) add(player.nowPlaying?.url);
		add(player.loading?.url);
		add(player.upNext?.url);
		if (player.nativePlayback?.armed) ids.add(player.nativePlayback.armed);
	}
	return ids;
}

export function registerCacheRoutes(app: Express, client: CustomClient) {
	const operate = auth(Permission.Operate, false);

	const failed = (res: Response, what: string, error: unknown) => {
		log.error(`Failed to ${what}`, { error });
		return res.sendStatus(500);
	};
	/** Why a song may not be touched now. An id is only taken if a file in the cache has it. */
	const refusal = async (id: string) => {
		if (!(await listSongs()).some((song) => song.id === id)) return { status: 404, error: "not-cached" };
		if (activeIds().includes(id)) return { status: 409, error: "downloading" };
		if (songsInUse(client).has(id)) return { status: 409, error: "in-use" };
		return null;
	};

	app.get("/api/admin/cache", operate, async (_req, res) => {
		try {
			const songs = await listSongs();
			const titles = titlesPlayed();
			const inUse = songsInUse(client);
			const downloading = new Set(activeIds());
			const maxGb = readSetting().MAX_CACHE_IN_GB;
			return res.json({
				bytes: songs.reduce((sum, song) => sum + song.bytes, 0),
				maxBytes: maxGb ? maxGb * 1024 ** 3 : null,
				songs: songs.map(
					(song): CachedSongView => ({
						...song,
						title: cachedVideoTitle(song.id) ?? titles.get(song.id) ?? null,
						state: downloading.has(song.id) ? "downloading" : inUse.has(song.id) ? "in-use" : "idle",
					}),
				),
			});
		} catch (error) {
			return failed(res, "list the song cache", error);
		}
	});

	app.delete("/api/admin/cache", operate, async (_req, res) => {
		try {
			const cleared = await clearCache(() => [...songsInUse(client), ...activeIds()]);
			forgetCacheSize();
			log.info(`Song cache cleared from the dashboard by account ${getRequestAccount(res)?.id}: ${cleared.songs} songs, ${Math.round(cleared.freedBytes / 1024 / 1024)} MB${cleared.failed ? `; ${cleared.failed} files could not be deleted` : ""}`);
			return res.json({ ...cleared, kept: (await listSongs()).length });
		} catch (error) {
			return failed(res, "clear the song cache", error);
		}
	});

	app.delete("/api/admin/cache/:id", operate, async (req, res) => {
		const id = String(req.params.id);
		try {
			const no = await refusal(id);
			if (no) return res.status(no.status).json({ error: no.error });
			await dropCached(id);
			forgetCacheSize();
			if (isCached(id)) return failed(res, `delete ${id} from the song cache`, new Error("The file is still there"));
			log.info(`${id} deleted from the song cache by account ${getRequestAccount(res)?.id}`);
			return res.sendStatus(200);
		} catch (error) {
			return failed(res, `delete ${id} from the song cache`, error);
		}
	});

	app.post("/api/admin/cache/:id/refetch", operate, async (req, res) => {
		const id = String(req.params.id);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const no = await refusal(id);
			if (no) return res.status(no.status).json({ error: no.error });
			log.info(`${id} is downloaded again for account ${getRequestAccount(res)?.id}`);
			const download = refetch(id);
			// After the wait nobody listens for how it ended; the download logs that itself
			download.catch(() => {});
			const result = await Promise.race([
				download,
				new Promise<"running">((resolve) => {
					timer = setTimeout(() => resolve("running"), WAIT_MS);
				}),
			]);
			forgetCacheSize();
			if (result === "running") return res.status(202).json({ running: true });
			if (result !== "done") return res.status(409).json({ error: result });
			return res.sendStatus(200);
		} catch (error) {
			log.warn(`Could not download ${id} again`, { error });
			return res.status(502).json({ error: "download-failed" });
		} finally {
			clearTimeout(timer);
		}
	});
}
