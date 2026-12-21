//! Reading Spotify and Apple Music links, and finding their songs on YouTube.
//!
//! The pure parts (link shapes, answer shapes, match scoring) are in
//! lib/musicLinkPlan.ts. This file fetches and caches.
//!
//! Spotify is read from its embed page, which needs no key. When
//! SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET are set, the Web API is tried
//! first: it lists every song of a long playlist, where the embed page stops
//! at the first hundred or so. Apple Music songs and albums come from the
//! public iTunes lookup; playlists from the web page.

import { Memo } from "./memo";
import { globalApp } from "./misc";
import {
	isSpotifyHost,
	isSpotifyShortLink,
	limiter,
	MAX_LINK_TRACKS,
	type MusicLink,
	type MusicListing,
	type MusicTrack,
	parseMusicLink,
	pickMatch,
	readApplePage,
	readItunesLookup,
	readSpotifyApiTrack,
	readSpotifyEmbed,
	searchQueryFor,
} from "./musicLinkPlan";
import { secret } from "./secrets";
import { searchYouTube, type YouTubeVideo } from "./youtube";

export { isMusicLink, parseMusicLink } from "./musicLinkPlan";
export type { MusicListing, MusicTrack } from "./musicLinkPlan";

const TIMEOUT_MS = 10_000;
/** Most pages of an album or playlist read from the Spotify API. */
const MAX_API_PAGES = 10;
/**
 * Most YouTube searches at once, across every link being matched, so several
 * long links do not get the bot throttled by YouTube in every server.
 */
const searchSlot = limiter(8);
/**
 * Longest a YouTube search may hold one of those slots. yt-search has no
 * timeout of its own, and a hung search would otherwise keep its slot, so a
 * few of them could stop matching in every server.
 */
const SEARCH_TIMEOUT_MS = 15_000;

/** The search, or an error once SEARCH_TIMEOUT_MS has passed without one. */
function searchWithTimeout(query: string): Promise<YouTubeVideo[]> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`YouTube search timed out after ${SEARCH_TIMEOUT_MS / 1000}s`)),
			SEARCH_TIMEOUT_MS,
		);
	});
	return Promise.race([searchYouTube(query), late]).finally(() => clearTimeout(timer));
}
/** A browser's, since both sites serve a bare page to clients they don't know. */
const USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** Playlists change, so their listings are kept a short while. */
const listings = new Memo<string, MusicListing>(10 * 60 * 1000, 200);
/**
 * Matches, by song. The same songs come back in many playlists, and each
 * match is a full YouTube search. A miss is not kept: it may be a search that
 * failed rather than a song with no upload.
 */
const matches = new Memo<string, YouTubeVideo | null>(
	24 * 60 * 60 * 1000,
	5000,
	(video) => video === null,
);

/** Forget every cached listing and match. For tests. */
export function forgetMusicLinks() {
	listings.clear();
	matches.clear();
	spotifyToken = null;
}

async function get(url: string, init: RequestInit = {}): Promise<Response> {
	const response = await fetch(url, {
		...init,
		headers: { "User-Agent": USER_AGENT, "Accept-Language": "en", ...init.headers },
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`${url} answered ${response.status}`);
	return response;
}

/** Most redirects a short link is followed through. */
const MAX_HOPS = 5;
/** Most of a short link's landing page that is read, in bytes. */
const MAX_PAGE_BYTES = 2 * 1024 * 1024;

/**
 * The music link `input` points at, following a Spotify short link if it is
 * one. Null when it is not a link to a song, album or playlist.
 *
 * Redirects are followed one at a time, only over https and only through
 * Spotify's hosts, so a short link cannot send the bot anywhere else.
 */
export async function resolveMusicLink(input: string): Promise<MusicLink | null> {
	const direct = parseMusicLink(input);
	if (direct || !isSpotifyShortLink(input)) return direct;
	try {
		const start = new URL(input.trim());
		start.protocol = "https:";
		let url = start.href;
		for (let hop = 0; ; hop++) {
			const at = new URL(url);
			if (at.protocol !== "https:" || !isSpotifyHost(at.hostname)) {
				throw new Error(`it leads off Spotify, to ${at.protocol}//${at.host}`);
			}
			const response = await fetch(url, {
				headers: { "User-Agent": USER_AGENT, "Accept-Language": "en" },
				redirect: "manual",
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			const location = response.headers.get("location");
			if (response.status >= 300 && response.status < 400 && location) {
				await response.body?.cancel().catch(() => {});
				if (hop >= MAX_HOPS) throw new Error("it redirects too many times");
				url = new URL(location, url).href;
				const landed = parseMusicLink(url);
				if (landed) return landed;
				continue;
			}
			if (!response.ok) throw new Error(`${url} answered ${response.status}`);
			// Some short links land on a page that sends the browser on by script
			const html = await readCapped(response, MAX_PAGE_BYTES);
			const inPage = /https:\/\/open\.spotify\.com\/[^"'\s<>]+/.exec(html)?.[0];
			return inPage ? parseMusicLink(inPage.replace(/&amp;/g, "&")) : null;
		}
	} catch (error) {
		globalApp.warn(`Could not follow ${input}: ${(error as Error).message}`);
		return null;
	}
}

/** The first `limit` bytes of a response's body, as text. */
async function readCapped(response: Response, limit: number): Promise<string> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let read = 0;
	while (read < limit) {
		const { done, value } = await reader.read();
		if (done) break;
		const chunk = value.subarray(0, limit - read);
		read += chunk.length;
		text += decoder.decode(chunk, { stream: true });
	}
	await reader.cancel().catch(() => {});
	return text + decoder.decode();
}

/** What the link lists. Throws when the service could not be read. */
export function readMusicLink(link: MusicLink): Promise<MusicListing> {
	return listings.get(`${link.service}:${link.kind}:${link.id}:${link.country ?? ""}`, async () => {
		const listing =
			link.service === "spotify" ? await readSpotify(link) : await readApple(link);
		if (!listing) throw new Error(`Nothing could be read from ${link.url}`);
		return listing;
	});
}

async function readSpotify(link: MusicLink): Promise<MusicListing | null> {
	if (secret("SPOTIFY_CLIENT_ID") && secret("SPOTIFY_CLIENT_SECRET")) {
		try {
			const listing = await readSpotifyApi(link);
			if (listing?.tracks.length) return listing;
		} catch (error) {
			// Spotify's own playlists and some regions refuse API apps, but
			// the embed page still lists them
			globalApp.warn(`Spotify API failed for ${link.url}, using the embed page: ${(error as Error).message}`);
		}
	}
	const html = await (await get(`https://open.spotify.com/embed/${link.kind}/${link.id}`)).text();
	return readSpotifyEmbed(html, link);
}

let spotifyToken: { value: string; until: number } | null = null;

async function spotifyAccess(): Promise<string> {
	if (spotifyToken && spotifyToken.until > Date.now()) return spotifyToken.value;
	const basic = btoa(`${secret("SPOTIFY_CLIENT_ID")}:${secret("SPOTIFY_CLIENT_SECRET")}`);
	const response = await get("https://accounts.spotify.com/api/token", {
		method: "POST",
		headers: {
			Authorization: `Basic ${basic}`,
			"Content-Type": "application/x-www-form-urlencoded",
		},
		body: "grant_type=client_credentials",
	});
	const body = (await response.json()) as { access_token?: string; expires_in?: number };
	if (!body.access_token) throw new Error("Spotify gave no access token");
	spotifyToken = {
		value: body.access_token,
		until: Date.now() + ((body.expires_in ?? 3600) - 60) * 1000,
	};
	return spotifyToken.value;
}

async function spotifyApi(pathOrUrl: string): Promise<Record<string, unknown>> {
	const url = pathOrUrl.startsWith("https://") ? pathOrUrl : `https://api.spotify.com/v1${pathOrUrl}`;
	if (!url.startsWith("https://api.spotify.com/")) throw new Error(`Unexpected Spotify page ${url}`);
	const response = await get(url, { headers: { Authorization: `Bearer ${await spotifyAccess()}` } });
	return (await response.json()) as Record<string, unknown>;
}

/**
 * A page of an album's or playlist's songs, in either shape: the one before
 * February 2026 (`tracks`, rows holding `track`) or the one after (`items`,
 * rows holding `item`). Album rows are the songs themselves.
 */
function apiPage(page: unknown): { rows: unknown[]; next: string | null } {
	const object = page as { items?: unknown; next?: unknown } | null;
	const rows = Array.isArray(object?.items) ? object.items : [];
	return {
		rows: rows.map((row) => {
			const wrapped = row as { item?: unknown; track?: unknown } | null;
			return wrapped && typeof wrapped === "object" && ("item" in wrapped || "track" in wrapped)
				? (wrapped.item ?? wrapped.track)
				: row;
		}),
		next: typeof object?.next === "string" ? object.next : null,
	};
}

async function readSpotifyApi(link: MusicLink): Promise<MusicListing | null> {
	if (link.kind === "track") {
		const song = readSpotifyApiTrack(await spotifyApi(`/tracks/${link.id}`));
		return song ? { link, title: song.title, tracks: [song] } : null;
	}
	const body = await spotifyApi(`/${link.kind}s/${link.id}`);
	const title = typeof body.name === "string" ? body.name : "";
	const tracks: MusicTrack[] = [];
	let page: { rows: unknown[]; next: string | null } = apiPage(body.items ?? body.tracks);
	// Rows that are not songs (episodes, removed tracks) are not counted, so
	// pages are capped too
	for (let pages = 1; ; pages++) {
		for (const row of page.rows) {
			const song = readSpotifyApiTrack(row);
			if (song) tracks.push(song);
		}
		if (!page.next || tracks.length >= MAX_LINK_TRACKS || pages >= MAX_API_PAGES) break;
		page = apiPage(await spotifyApi(page.next));
	}
	return { link, title, tracks: tracks.slice(0, MAX_LINK_TRACKS) };
}

async function readApple(link: MusicLink): Promise<MusicListing | null> {
	if (link.kind === "playlist") {
		const html = await (await get(`https://music.apple.com/${link.country ?? "us"}/playlist/${link.id}`)).text();
		return readApplePage(html, link);
	}
	const query = new URLSearchParams({
		id: link.id,
		entity: "song",
		limit: String(MAX_LINK_TRACKS),
		country: link.country ?? "us",
	});
	const response = await get(`https://itunes.apple.com/lookup?${query}`);
	const listing = readItunesLookup(await response.json(), link);
	if (!listing || link.kind !== "track") return listing;
	// A song lookup can also return the album it is on: keep the song only
	const song = listing.tracks[0];
	return { link, title: song.title, tracks: [song] };
}

/** The YouTube video that is this song, or null when none fits. */
export function matchTrack(song: MusicTrack): Promise<YouTubeVideo | null> {
	const key = `${song.artists.join(",")}|${song.title}|${song.durationSec}`.toLowerCase();
	return matches.get(key, async () => {
		const hits = await searchSlot(() => searchWithTimeout(searchQueryFor(song)));
		return pickMatch(song, hits);
	});
}

/**
 * Match songs in order, a few at a time, calling `onMatch` with each result
 * by its index. Stops early when `stillWanted` turns false, such as when the
 * player was stopped while the songs were being found.
 */
export async function matchTracks(
	songs: MusicTrack[],
	onMatch: (index: number, video: YouTubeVideo | null) => void,
	stillWanted: () => boolean = () => true,
	parallel = 4,
	match: (song: MusicTrack) => Promise<YouTubeVideo | null> = matchTrack,
): Promise<void> {
	let next = 0;
	const worker = async () => {
		while (next < songs.length && stillWanted()) {
			const index = next++;
			let video: YouTubeVideo | null = null;
			try {
				video = await match(songs[index]);
			} catch (error) {
				globalApp.warn(`No YouTube match for "${searchQueryFor(songs[index])}": ${(error as Error).message}`);
			}
			onMatch(index, video);
		}
	};
	await Promise.all(Array.from({ length: Math.min(parallel, songs.length) }, worker));
}
