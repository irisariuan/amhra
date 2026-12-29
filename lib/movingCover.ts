import { type AlbumCovers, coversOf, pickAlbums, readAlbum, readAlbums } from "./movingCoverPlan";
import type { SongInfo } from "./songInfoPlan";

/**
 * Looks up the covers of an album's editions, moving ones too, on Apple Music, which needs no key. Only the
 * artist's and album's names are sent. lib/songInfo.ts keeps the answers.
 *
 * This reads Apple's web pages, which may change any day: then songs simply
 * have their normal cover alone.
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

/** The covers of a song's album, or null when it is not there. Throws when Apple could not be asked. */
export async function findAlbumCovers(info: SongInfo): Promise<AlbumCovers | null> {
	if (!info.album) return null;
	for (const store of STORES) {
		const query = new URLSearchParams({ term: `${info.mainArtist} ${info.album}` });
		const found = await get(`https://music.apple.com/${store}/search?${query}`);
		const fitting = found ? pickAlbums(readAlbums(await found.text()), info) : [];
		if (!fitting.length) continue;
		const pages = await Promise.all(fitting.map(({ id }) => get(`https://music.apple.com/${store}/album/${id}`)));
		return coversOf((await Promise.all(pages.map(async (page) => page && readAlbum(await page.text())))).filter((album) => album !== null));
	}
	return null;
}
