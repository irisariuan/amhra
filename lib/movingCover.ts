import { type MovingCover, pickAlbums, readAlbums, readMovingCover } from "./movingCoverPlan";
import type { SongInfo } from "./songInfoPlan";

/**
 * Looks up an album's moving cover on Apple Music, which needs no key. Only the
 * artist's and album's names are sent. lib/songInfo.ts keeps the answers.
 *
 * This reads Apple's web pages, which may change any day: then songs simply
 * have no moving cover.
 */

const TIMEOUT_MS = 10_000;
/** The pages are served in full only to browsers. */
const USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
/** Whose store is searched, in turn: many songs from Asia are only in the second. */
const STORES = ["us", "jp"];

/** Whether Apple Music may be asked: MOVING_COVERS=0 in `.env` turns it off. */
export function movingCoversOn() {
	return process.env.MOVING_COVERS !== "0";
}

async function get(url: string): Promise<Response | null> {
	const response = await fetch(url, {
		headers: { "user-agent": USER_AGENT, "accept-language": "en" },
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (response.ok) return response;
	await response.body?.cancel();
	if (response.status === 404) return null;
	throw new Error(`${new URL(url).host} answered ${response.status}`);
}

/** The moving cover of a song's album, or null when it has none. Throws when Apple could not be asked. */
export async function findMovingCover(info: SongInfo): Promise<MovingCover | null> {
	if (!info.album) return null;
	for (const store of STORES) {
		const query = new URLSearchParams({ term: `${info.mainArtist} ${info.album}` });
		const found = await get(`https://music.apple.com/${store}/search?${query}`);
		const fitting = found ? pickAlbums(readAlbums(await found.text()), info) : [];
		for (const { id } of fitting) {
			const page = await get(`https://music.apple.com/${store}/album/${id}`);
			const cover = page && readMovingCover(await page.text());
			if (cover) return cover;
		}
		if (fitting.length) return null;
	}
	return null;
}
