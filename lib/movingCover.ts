import { type AlbumCovers, type AppleArtist, type ArtistLogo, artistOf, coversOf, type MovingCover, ownReleases, pickAlbums, readAlbum, readAlbums, readLogo, readSongs, releasesOf } from "./movingCoverPlan";
import type { SongInfo } from "./songInfoPlan";

/**
 * Looks up the covers of an album's editions, moving ones too, and the artist's logo on Apple Music, which
 * needs no key. Only the names of the artist and the album or song are sent, and the ids Apple itself gave for them. lib/songInfo.ts keeps the answers.
 *
 * This reads Apple's web pages, which may change any day: then songs simply
 * have their normal cover alone, and the artist's name as plain text.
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

async function getAlbums(store: string, ids: string[]) {
	const pages = await Promise.all(ids.map((id) => get(`https://music.apple.com/${store}/album/${id}`)));
	return (await Promise.all(pages.map(async (page) => page && readAlbum(await page.text())))).filter((album) => album !== null);
}

/**
 * The moving covers of whatever else a song came out on, such as its single: many have one while the album has none.
 * Empty when there is none. Throws when Apple could not be asked.
 */
export async function findReleases(info: SongInfo): Promise<MovingCover[]> {
	for (const store of STORES) {
		const query = new URLSearchParams({ term: `${info.mainArtist} ${info.title}` });
		const found = await get(`https://music.apple.com/${store}/search?${query}`);
		const ids = found ? releasesOf(readSongs(await found.text()), info) : [];
		if (ids.length) return coversOf(ownReleases(await getAlbums(store, ids), info)).moving;
	}
	return [];
}

/** The covers of a song's album and whose it is, or null when it is not there. Throws when Apple could not be asked. */
export async function findAlbum(info: SongInfo): Promise<{ covers: AlbumCovers; artist: AppleArtist | null } | null> {
	if (!info.album) return null;
	for (const store of STORES) {
		const query = new URLSearchParams({ term: `${info.mainArtist} ${info.album}` });
		const found = await get(`https://music.apple.com/${store}/search?${query}`);
		const fitting = found ? pickAlbums(readAlbums(await found.text()), info) : [];
		if (!fitting.length) continue;
		const albums = await getAlbums(store, fitting.map(({ id }) => id));
		const id = artistOf(albums, info);
		return { covers: coversOf(albums), artist: id ? { store, id } : null };
	}
	return null;
}

/** An artist's logo, or null when they have none. Throws when Apple could not be asked. */
export async function findLogo({ store, id }: AppleArtist): Promise<ArtistLogo | null> {
	const page = await get(`https://music.apple.com/${store}/artist/${id}`);
	return page && readLogo(await page.text());
}

const MAX_LOGO_BYTES = 5 * 1024 * 1024;

/** A logo as a PNG that fits in a square of this many pixels; null when it is not there, or too large. Throws when Apple could not be asked. */
export async function fetchLogo({ path }: ArtistLogo, side: number): Promise<Buffer | null> {
	const response = await get(`https://is1-ssl.mzstatic.com${path}/${side}x${side}bb.png`);
	if (!response || Number(response.headers.get("content-length") ?? 0) > MAX_LOGO_BYTES) {
		await response?.body?.cancel();
		return null;
	}
	return Buffer.from(await response.arrayBuffer());
}
