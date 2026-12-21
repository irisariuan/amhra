//! Spotify and Apple Music links, matched to YouTube.
//!
//! Neither service lets the bot stream its audio, so a pasted link is read for
//! what it lists — one song, an album or a playlist — and each song is found
//! on YouTube by its name, its artists and its length. This file is the pure
//! part: reading links, reading the services' answers, and scoring YouTube
//! hits. The network side is lib/musicLinks.ts.

/** Which service a link is from. */
export type MusicService = "spotify" | "appleMusic";

/** What a link points at. */
export type MusicLinkKind = "track" | "album" | "playlist";

export interface MusicLink {
	service: MusicService;
	kind: MusicLinkKind;
	/** The service's id of the track, album or playlist. */
	id: string;
	/** Apple Music only: the storefront (`us`, `jp`, …) the link is from. */
	country?: string;
	/** A tidy link to the same thing, shown in replies. */
	url: string;
}

/** One song as the service lists it. */
export interface MusicTrack {
	title: string;
	artists: string[];
	/** Length in seconds, or 0 when the service did not say. */
	durationSec: number;
}

/** What a link lists. */
export interface MusicListing {
	link: MusicLink;
	/** The album's or playlist's name, or the song's for a track link. */
	title: string;
	tracks: MusicTrack[];
}

/** A YouTube hit, as lib/youtube.ts returns them. */
export interface MatchCandidate {
	url: string;
	title: string;
	durationInSec: number;
	channel: { name: string };
}

/** Most songs read from one link: the same cap a YouTube playlist page gives. */
export const MAX_LINK_TRACKS = 200;

const SPOTIFY_HOSTS = new Set(["open.spotify.com", "play.spotify.com"]);
const SPOTIFY_SHORT_HOSTS = new Set(["spotify.link", "spotify.app.link"]);
const APPLE_HOSTS = new Set([
	"music.apple.com",
	"geo.music.apple.com",
	"itunes.apple.com",
	"embed.music.apple.com",
]);

/**
 * A Spotify host a short link may be followed through: the short-link hosts
 * and spotify.com's own.
 */
export function isSpotifyHost(hostname: string): boolean {
	return SPOTIFY_SHORT_HOSTS.has(hostname) || hostname === "spotify.com" || hostname.endsWith(".spotify.com");
}

/**
 * A limit on how many of `run` go at once, across every caller: the rest
 * wait their turn, first come first served.
 */
export function limiter(max: number) {
	let running = 0;
	const waiting: (() => void)[] = [];
	return async <T>(run: () => Promise<T>): Promise<T> => {
		if (running < max) running++;
		else await new Promise<void>((resolve) => waiting.push(resolve));
		try {
			return await run();
		} finally {
			// The slot goes straight to the next in line, if any
			const nextUp = waiting.shift();
			if (nextUp) nextUp();
			else running--;
		}
	};
}

/**
 * A Spotify short link (`spotify.link/…`), which has to be followed to learn
 * what it points at. Kept apart from {@link parseMusicLink} so that one stays
 * free of the network.
 */
export function isSpotifyShortLink(input: string): boolean {
	const url = toUrl(input);
	return !!url && SPOTIFY_SHORT_HOSTS.has(url.hostname);
}

function toUrl(input: string): URL | null {
	const text = input.trim();
	if (!/^https?:\/\//i.test(text)) return null;
	try {
		return new URL(text);
	} catch {
		return null;
	}
}

const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;
const KINDS = new Set<MusicLinkKind>(["track", "album", "playlist"]);

/**
 * The Spotify or Apple Music thing a link points at, or null for anything else.
 *
 * Takes `spotify:track:…` URIs too, which the desktop app copies. Artist,
 * show and episode links are left out: an artist has no fixed list, and
 * podcasts are not music.
 */
export function parseMusicLink(input: string): MusicLink | null {
	const text = input.trim();
	const uri = /^spotify:(track|album|playlist):([A-Za-z0-9]{22})$/.exec(text);
	if (uri) return spotifyLink(uri[1] as MusicLinkKind, uri[2]);

	const url = toUrl(text);
	if (!url) return null;
	const parts = url.pathname.split("/").filter(Boolean);

	if (SPOTIFY_HOSTS.has(url.hostname)) {
		// `/intl-ja/track/…` is the same track in another language, and
		// `/embed/track/…` is the player widget for it
		while (parts[0] && (/^intl-/i.test(parts[0]) || parts[0] === "embed")) {
			parts.shift();
		}
		// Old links name the owner: /user/{name}/playlist/{id}
		if (parts[0] === "user" && parts[2] === "playlist") parts.splice(0, 2);
		const [kind, id] = parts;
		if (!KINDS.has(kind as MusicLinkKind) || !id || !SPOTIFY_ID.test(id)) {
			return null;
		}
		return spotifyLink(kind as MusicLinkKind, id);
	}

	if (APPLE_HOSTS.has(url.hostname)) {
		// /{country}/{kind}/{slug}/{id}, where the slug is sometimes missing
		let country: string | undefined;
		if (parts[0] && /^[a-z]{2}$/i.test(parts[0])) {
			country = parts.shift()?.toLowerCase();
		}
		const kind = parts[0];
		const id = parts.at(-1);
		if (!id || parts.length < 2) return null;
		const songInAlbum = url.searchParams.get("i");
		if (kind === "album") {
			if (songInAlbum && /^\d+$/.test(songInAlbum)) {
				return appleLink("track", songInAlbum, country);
			}
			const albumId = id.replace(/^id/, "");
			return /^\d+$/.test(albumId) ? appleLink("album", albumId, country) : null;
		}
		if (kind === "song") {
			const songId = id.replace(/^id/, "");
			return /^\d+$/.test(songId) ? appleLink("track", songId, country) : null;
		}
		if (kind === "playlist") {
			return /^pl\.[A-Za-z0-9-]+$/.test(id) ? appleLink("playlist", id, country) : null;
		}
	}
	return null;
}

export function isMusicLink(input: string): boolean {
	return parseMusicLink(input) !== null || isSpotifyShortLink(input);
}

function spotifyLink(kind: MusicLinkKind, id: string): MusicLink {
	return { service: "spotify", kind, id, url: `https://open.spotify.com/${kind}/${id}` };
}

function appleLink(kind: MusicLinkKind, id: string, country = "us"): MusicLink {
	const path = kind === "track" ? "song" : kind;
	return {
		service: "appleMusic",
		kind,
		id,
		country,
		url: `https://music.apple.com/${country}/${path}/${id}`,
	};
}

/** The JSON inside `<script id="{id}" …>…</script>`, or null. */
export function scriptJson(html: string, id: string): unknown {
	const open = new RegExp(`<script[^>]*\\bid=["']${id}["'][^>]*>`, "i").exec(html);
	if (!open) return null;
	const start = open.index + open[0].length;
	const end = html.indexOf("</script>", start);
	if (end < 0) return null;
	try {
		return JSON.parse(html.slice(start, end));
	} catch {
		return null;
	}
}

function str(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function record(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** Artist names, from a list of `{ name }` or a "A, B" subtitle. */
function artistNames(list: unknown, subtitle?: unknown): string[] {
	if (Array.isArray(list)) {
		const names = list.map((artist) => str(record(artist)?.name)).filter(Boolean);
		if (names.length) return names;
	}
	return str(subtitle)
		.split(/\s*,\s*/)
		.filter(Boolean);
}

function track(title: string, artists: string[], durationSec: number): MusicTrack | null {
	if (!title) return null;
	return { title, artists, durationSec: Math.round(Math.max(0, durationSec)) };
}

function capped(tracks: (MusicTrack | null)[]): MusicTrack[] {
	return tracks.filter((item): item is MusicTrack => item !== null).slice(0, MAX_LINK_TRACKS);
}

/**
 * The songs on Spotify's embed page (`open.spotify.com/embed/…`).
 *
 * The page is the player widget sites put on their pages, and it needs no key.
 * Its `__NEXT_DATA__` holds the entity: a track carries its own name, artists
 * and length; an album or playlist carries a `trackList` whose rows put the
 * artists in `subtitle`. Lengths are in milliseconds.
 */
export function readSpotifyEmbed(html: string, link: MusicLink): MusicListing | null {
	const data = record(scriptJson(html, "__NEXT_DATA__"));
	const entity = record(
		record(record(record(record(data?.props)?.pageProps)?.state)?.data)?.entity,
	);
	if (!entity) return null;
	const name = str(entity.name) || str(entity.title);
	const list = entity.trackList;
	if (Array.isArray(list)) {
		const tracks = capped(
			list.map((row) => {
				const item = record(row);
				if (!item) return null;
				return track(
					str(item.title) || str(item.name),
					artistNames(item.artists, item.subtitle),
					num(item.duration) / 1000,
				);
			}),
		);
		return { link, title: name, tracks };
	}
	const single = track(name, artistNames(entity.artists, entity.subtitle), num(entity.duration) / 1000);
	return single ? { link, title: name, tracks: [single] } : null;
}

/** One track object from Spotify's Web API. */
export function readSpotifyApiTrack(value: unknown): MusicTrack | null {
	const item = record(value);
	if (!item || item.type === "episode") return null;
	return track(str(item.name), artistNames(item.artists), num(item.duration_ms) / 1000);
}

/**
 * The songs in an iTunes lookup answer (`itunes.apple.com/lookup?…&entity=song`).
 *
 * The answer opens with the album (`wrapperType: "collection"`) when an album
 * was asked for, then lists its songs; a song lookup is the song alone.
 * Lengths are in milliseconds.
 */
export function readItunesLookup(value: unknown, link: MusicLink): MusicListing | null {
	const results = record(value)?.results;
	if (!Array.isArray(results)) return null;
	let title = "";
	const songs: { disc: number; number: number; track: MusicTrack | null }[] = [];
	for (const row of results) {
		const item = record(row);
		if (!item) continue;
		if (item.wrapperType === "collection") {
			title = str(item.collectionName);
		} else if (item.wrapperType === "track" && item.kind === "song") {
			songs.push({
				disc: num(item.discNumber),
				number: num(item.trackNumber),
				track: track(
					str(item.trackName),
					[str(item.artistName)].filter(Boolean),
					num(item.trackTimeMillis) / 1000,
				),
			});
		}
	}
	// The lookup does not promise album order
	songs.sort((a, b) => a.disc - b.disc || a.number - b.number);
	const tracks = capped(songs.map((song) => song.track));
	if (!tracks.length) return null;
	return { link, title: title || tracks[0].title, tracks };
}

/**
 * The songs on an Apple Music web page, for playlists, which the iTunes
 * lookup does not cover.
 *
 * The page carries its data twice. `serialized-server-data` is what the site
 * renders from: rows with `title`, `artistName` and `duration` in
 * milliseconds. The schema.org block (`schema:music-playlist`) is the fallback,
 * with ISO 8601 lengths and, on some pages, the artists under `byArtist`.
 */
export function readApplePage(html: string, link: MusicLink): MusicListing | null {
	const pageTitle = metaContent(html, "og:title");
	const served = scriptJson(html, "serialized-server-data");
	if (served) {
		const rows: MusicTrack[] = [];
		walk(served, (node) => {
			const title = str(node.title);
			const artist = str(node.artistName);
			if (!title || !artist || typeof node.duration !== "number") return false;
			const row = track(title, [artist], num(node.duration) / 1000);
			if (row) rows.push(row);
			return true;
		});
		if (rows.length) {
			return { link, title: playlistName(served) || pageTitle, tracks: capped(rows) };
		}
	}
	const schema = record(scriptJson(html, "schema:music-playlist"));
	if (schema && Array.isArray(schema.track)) {
		const tracks = capped(
			schema.track.map((row) => {
				const item = record(row);
				if (!item) return null;
				const by = item.byArtist;
				return track(
					str(item.name),
					artistNames(Array.isArray(by) ? by : by ? [by] : []),
					isoDuration(str(item.duration)),
				);
			}),
		);
		if (tracks.length) return { link, title: str(schema.name) || pageTitle, tracks };
	}
	return null;
}

/** The playlist's own name in the served data: its header section's title. */
function playlistName(served: unknown): string {
	let name = "";
	walk(served, (node) => {
		if (name) return true;
		if (node.itemKind === "containerDetailHeaderLockup" || node.id === "playlist-detail-header-section") {
			const items = node.items;
			const first = Array.isArray(items) ? record(items[0]) : null;
			name = str(first?.title);
			return true;
		}
		return false;
	});
	return name;
}

/**
 * Visit every object under `root`, depth first in document order. `visit`
 * returning true means the node was used, and its children are skipped.
 */
function walk(root: unknown, visit: (node: Record<string, unknown>) => boolean) {
	const stack: unknown[] = [root];
	while (stack.length) {
		const node = stack.pop();
		if (Array.isArray(node)) {
			for (let i = node.length - 1; i >= 0; i--) stack.push(node[i]);
			continue;
		}
		const object = record(node);
		if (!object || visit(object)) continue;
		const values = Object.values(object);
		for (let i = values.length - 1; i >= 0; i--) stack.push(values[i]);
	}
}

function metaContent(html: string, property: string): string {
	const tag = new RegExp(
		`<meta[^>]*(?:property|name)=["']${property}["'][^>]*>`,
		"i",
	).exec(html)?.[0];
	const content = tag && /content=["']([^"']*)["']/i.exec(tag)?.[1];
	return content ? decodeEntities(content).trim() : "";
}

function decodeEntities(text: string): string {
	return text
		.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
		.replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
}

/** Seconds in an ISO 8601 length such as `PT3M25S`, or 0. */
export function isoDuration(text: string): number {
	const match = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(text);
	if (!match) return 0;
	const [, d, h, m, s] = match;
	return Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0);
}

/** The text a YouTube search for the song is made with. */
export function searchQueryFor(song: MusicTrack): string {
	const artist = song.artists[0];
	return artist ? `${artist} - ${song.title}` : song.title;
}

/** Lowercase, width-folded, with punctuation turned into spaces. */
export function normalizeText(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

/**
 * Words that mark a different recording of the song. They count against a hit
 * only when the song's own title lacks them: a song called "… (Live)" should
 * find the live video.
 */
const OTHER_VERSIONS = [
	"live",
	"cover",
	"remix",
	"karaoke",
	"instrumental",
	"nightcore",
	"sped up",
	"slowed",
	"reverb",
	"8d",
	"reaction",
	"acoustic",
	"piano",
	"tutorial",
	"lesson",
	"中字",
	"翻唱",
	"歌ってみた",
	"弾いてみた",
	"커버",
];

/**
 * Whether normalized `text` has `word`: as a whole word for Latin words, so
 * "live" does not hit "alive", and anywhere for scripts without spaces.
 */
function hasWord(text: string, word: string): boolean {
	if (/^[a-z0-9 ]+$/.test(word)) return ` ${text} `.includes(` ${word} `);
	return text.includes(word);
}

/** How much of the song's title shows up in the hit's text, 0 to 1. */
function titleCoverage(songTitle: string, text: string): number {
	// "Song (feat. X)" and "Song - 2011 Remaster" are still "Song"
	const core = normalizeText(songTitle.replace(/\s*[([].*?[)\]]\s*/g, " ").replace(/\s+-\s+.*$/, ""));
	const full = normalizeText(songTitle);
	if (!core) return 0;
	const flat = text.replace(/\s+/g, "");
	// Scripts written without spaces match on the whole run of characters
	if (flat.includes(core.replace(/\s+/g, "")) || flat.includes(full.replace(/\s+/g, ""))) return 1;
	const words = core.split(" ").filter(Boolean);
	const have = new Set(text.split(" "));
	return words.filter((word) => have.has(word)).length / words.length;
}

/**
 * How well a YouTube hit fits a song: higher is better, and below
 * {@link MIN_MATCH_SCORE} it is not the song.
 *
 * Length is the strongest sign, since a re-upload, a live take and a cover
 * rarely run within a few seconds of the record. Then the title, the artist
 * (in the title or as the channel, as with the auto-made "Artist - Topic"
 * channels that carry the studio audio), and words naming another version.
 * Search order breaks ties.
 */
export function scoreCandidate(song: MusicTrack, hit: MatchCandidate, rank = 0): number {
	const title = normalizeText(hit.title);
	const channel = normalizeText(hit.channel.name);
	const text = `${title} ${channel}`;
	let score = 0;

	score += 40 * titleCoverage(song.title, text);

	const artists = song.artists.map(normalizeText).filter(Boolean);
	if (artists.some((artist) => text.replace(/\s+/g, "").includes(artist.replace(/\s+/g, "")))) {
		score += 20;
	}
	if (/ topic$/.test(channel)) score += 10;
	if (/vevo|official/.test(text)) score += 5;

	if (song.durationSec > 0 && hit.durationInSec > 0) {
		const off = Math.abs(song.durationSec - hit.durationInSec);
		if (off <= 3) score += 30;
		else if (off <= 10) score += 20;
		else if (off <= 30) score += 5;
		else if (off <= 90) score -= 15;
		else score -= 40;
	}

	const own = normalizeText(song.title);
	for (const word of OTHER_VERSIONS) {
		if (hasWord(title, word) && !hasWord(own, word)) score -= 25;
	}

	return score + Math.max(0, 8 - rank);
}

/** Below this, no hit is taken as the song. */
export const MIN_MATCH_SCORE = 35;

/** The hit that best fits the song, or null when none fits well enough. */
export function pickMatch<T extends MatchCandidate>(song: MusicTrack, hits: T[]): T | null {
	let best: T | null = null;
	let bestScore = Number.NEGATIVE_INFINITY;
	hits.slice(0, 10).forEach((hit, rank) => {
		const score = scoreCandidate(song, hit, rank);
		if (score > bestScore) {
			best = hit;
			bestScore = score;
		}
	});
	return bestScore >= MIN_MATCH_SCORE ? best : null;
}

/** A song as shown in a reply: "Artist - Title". */
export function songLabel(song: MusicTrack): string {
	return searchQueryFor(song);
}

/**
 * The run of finished results from `from` on, stopping at the first one still
 * being searched for (`undefined`), so songs are queued in the link's order
 * even though they are found out of it.
 */
export function readyRun<T>(results: (T | undefined)[], from: number): { run: T[]; next: number } {
	let next = from;
	const run: T[] = [];
	while (next < results.length && results[next] !== undefined) {
		run.push(results[next] as T);
		next++;
	}
	return { run, next };
}

/**
 * Where the next run of a link's songs goes in the queue. Appended normally;
 * with "play next", right after the link's last queued song if it is still
 * waiting, or at the front once it has started.
 */
export function insertIndexAfter(queue: { url: string }[], lastUrl: string | null, next: boolean): number | undefined {
	if (!next) return undefined;
	if (!lastUrl) return 0;
	// The last copy: the same video may also be queued earlier, by hand or
	// as another of the link's songs
	const at = queue.findLastIndex((item) => item.url === lastUrl);
	return at >= 0 ? at + 1 : 0;
}

/** "a, b, c and 4 more" style list of songs, longest `shown` names. */
export function missedList(songs: MusicTrack[], shown = 5): { names: string; more: number } {
	return {
		names: songs.slice(0, shown).map(songLabel).join(", "),
		more: Math.max(0, songs.length - shown),
	};
}
