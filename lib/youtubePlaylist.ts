//! Playlist listing over YouTube's InnerTube `browse` endpoint.
//!
//! yt-search reads playlists out of the watch page's `playlistVideoListRenderer`,
//! which YouTube's web client no longer emits — the entries come back as
//! `lockupViewModel` instead, so its parser throws on every playlist and nothing
//! could be queued from one. Asking InnerTube directly avoids the scrape: it is
//! the same call the site makes, it pages 100 entries at a time, and the
//! response shape is the one the Rust fetcher already talks to.
//!
//! Kept apart from `youtube.ts`, which holds the ytdl-core session and its
//! cookies from the bot's settings; nothing here needs either, and the
//! separation keeps this unit testable on its own.

import { logger } from "./log/logger";

const log = logger("download");

const INNERTUBE = "https://www.youtube.com/youtubei/v1";
const WATCH_URL = "https://www.youtube.com/watch?v=";

/** Where a visitor id is minted: the home page embeds one in its `ytcfg` blob. */
const HOME_PAGE = "https://www.youtube.com/";
/** Only for minting — the home page hands a visitor id to a browser. */
const MINT_USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * The web client returns 100 entries a page in the current `lockupViewModel`
 * shape. iOS still answers with the classic `playlistVideoRenderer`, 20 a page,
 * and stands by for the day the web shape changes again.
 */
const CLIENTS = [
	{
		clientName: "WEB",
		clientVersion: "2.20250120.00.00",
		hl: "en",
		gl: "US",
	},
	{
		clientName: "IOS",
		clientVersion: "20.03.02",
		deviceMake: "Apple",
		deviceModel: "iPhone16,2",
		hl: "en",
		gl: "US",
	},
] as const;

/** The web client on its own, for calls with no fallback worth making. */
export const WEB_CLIENT = CLIENTS[0];

/** The radio and playlists wait for these answers. */
const TIMEOUT_MS = 15_000;

/** Runaway guard: 100 pages of the web client is 10k entries. */
const MAX_PAGES = 100;

export interface PlaylistVideo {
	id: string;
	url: string;
	title: string;
	durationInSec: number;
	channel: { name: string; url: string };
	thumbnails: { url: string }[];
}

export interface PlaylistListing {
	url: string;
	title: string;
	videos: PlaylistVideo[];
}

const YOUTUBE_HOSTS = new Set([
	"youtube.com",
	"www.youtube.com",
	"m.youtube.com",
	"music.youtube.com",
	"youtu.be",
	"www.youtu.be",
]);

/**
 * The `list` id of a playlist URL, or null.
 *
 * A watch link carrying `list=` counts: that is what the share button hands out
 * while a playlist is open, and dropping the parameter would quietly queue one
 * song where the user asked for the set.
 *
 * Mixes (`RD…`) and the personal queues (`LL`, `WL`) are refused. They are
 * generated per session rather than stored, so `browse` has nothing to return
 * for them — a mix link still plays as the plain video it points at.
 */
export function getPlaylistId(url: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (!YOUTUBE_HOSTS.has(parsed.hostname)) return null;
	const listId = parsed.searchParams.get("list");
	if (!listId) return null;
	if (/^(RD|UL|LL|WL)/.test(listId)) return null;
	return listId;
}

export function isPlaylistUrl(url: string): boolean {
	return getPlaylistId(url) !== null;
}

export function playlistUrlOf(listId: string): string {
	return `https://www.youtube.com/playlist?list=${listId}`;
}

/** Collect every value stored under `key`, at any depth. */
function collect(node: unknown, key: string, out: unknown[] = []): unknown[] {
	if (!node || typeof node !== "object") return out;
	if (Array.isArray(node)) {
		for (const item of node) collect(item, key, out);
		return out;
	}
	for (const [k, value] of Object.entries(node)) {
		if (k === key) out.push(value);
		collect(value, key, out);
	}
	return out;
}

type Json = Record<string, any>;

/** "3:55" or "1:02:03" as seconds. */
function parseDuration(text: string | undefined): number {
	if (!text) return 0;
	const parts = text.split(":").map((part) => Number.parseInt(part, 10));
	if (parts.some((part) => Number.isNaN(part))) return 0;
	return parts.reduce((total, part) => total * 60 + part, 0);
}

function videoOf(
	id: string,
	title: string,
	durationInSec: number,
	channelName: string,
	channelId: string | undefined,
	thumbnails: string[],
): PlaylistVideo {
	return {
		id,
		url: `${WATCH_URL}${id}`,
		title,
		durationInSec,
		channel: {
			name: channelName,
			url: channelId ? `https://www.youtube.com/channel/${channelId}` : "",
		},
		thumbnails: thumbnails.map((url) => ({ url })),
	};
}

/** Current web shape. */
function parseLockup(lockup: Json): PlaylistVideo | null {
	if (lockup?.contentType !== "LOCKUP_CONTENT_TYPE_VIDEO") return null;
	const id = lockup.contentId;
	if (typeof id !== "string" || !id) return null;

	const metadata = lockup.metadata?.lockupMetadataViewModel;
	const title = metadata?.title?.content;
	if (typeof title !== "string") return null;

	const rows =
		metadata?.metadata?.contentMetadataViewModel?.metadataRows ?? [];
	const channelName = rows[0]?.metadataParts?.[0]?.text?.content ?? "";
	const channelId = (collect(rows[0], "browseEndpoint")[0] as Json | undefined)
		?.browseId;

	// The runtime badge under the thumbnail is the only duration the web shape
	// carries, and a live or upcoming entry has none — 0 reads as "unknown"
	// everywhere durations are shown.
	const badges = collect(lockup.contentImage, "thumbnailBadgeViewModel") as Json[];
	const durationText = badges
		.map((badge) => badge?.text)
		.find((text): text is string => /^\d+(:\d\d)+$/.test(text ?? ""));

	const sources: Json[] =
		lockup.contentImage?.thumbnailViewModel?.image?.sources ?? [];

	return videoOf(
		id,
		title,
		parseDuration(durationText),
		channelName,
		typeof channelId === "string" ? channelId : undefined,
		sources
			.map((source) => source?.url)
			.filter((url): url is string => typeof url === "string"),
	);
}

/** Classic shape, still served to the iOS client. */
function parseClassic(renderer: Json): PlaylistVideo | null {
	const id = renderer?.videoId;
	if (typeof id !== "string" || !id) return null;
	const title =
		renderer.title?.runs?.[0]?.text ?? renderer.title?.simpleText ?? "";
	const byline = renderer.shortBylineText?.runs?.[0];
	const durationInSec =
		Number.parseInt(renderer.lengthSeconds ?? "", 10) ||
		parseDuration(renderer.lengthText?.runs?.[0]?.text ?? renderer.lengthText?.simpleText);
	const thumbnails: Json[] = renderer.thumbnail?.thumbnails ?? [];
	return videoOf(
		id,
		title,
		durationInSec,
		byline?.text ?? "",
		byline?.navigationEndpoint?.browseEndpoint?.browseId,
		thumbnails
			.map((thumbnail) => thumbnail?.url)
			.filter((url): url is string => typeof url === "string"),
	);
}

interface Page {
	videos: PlaylistVideo[];
	/** Asks for the page after this one; null on the last */
	continuation: string | null;
}

function parsePage(response: Json): Page {
	const videos = [
		...(collect(response, "lockupViewModel") as Json[]).map(parseLockup),
		...(collect(response, "playlistVideoRenderer") as Json[]).map(parseClassic),
	].filter((video): video is PlaylistVideo => video !== null);

	return { videos, continuation: continuationOf(response) };
}

function continuationOf(response: Json): string | null {
	const web = (collect(response, "continuationItemRenderer")[0] as Json | undefined)
		?.continuationEndpoint?.continuationCommand?.token;
	const legacy = (collect(response, "nextContinuationData")[0] as Json | undefined)
		?.continuation;

	return (
		(typeof web === "string" && web) ||
		(typeof legacy === "string" && legacy) ||
		null
	);
}

function titleOf(response: Json): string {
	const metadata = collect(response, "playlistMetadataRenderer")[0] as
		| Json
		| undefined;
	const header = collect(response, "playlistHeaderRenderer")[0] as
		| Json
		| undefined;
	return (
		metadata?.title ??
		header?.title?.simpleText ??
		header?.title?.runs?.[0]?.text ??
		"Playlist"
	);
}

/**
 * Pull the visitor id out of the home page's inline config.
 *
 * A scan rather than an HTML or JS parse: the value appears as a plain JSON
 * string field in a script blob, and anything more thorough would be parsing
 * megabytes of markup for one base64 field that either matches or does not.
 */
export function scrapeVisitorData(page: string): string | null {
	const key = '"visitorData":"';
	const start = page.indexOf(key);
	if (start < 0) return null;
	const end = page.indexOf('"', start + key.length);
	if (end < 0) return null;
	const value = page.slice(start + key.length, end);
	// Real ids are ~500 characters of base64; anything tiny is a truncated page
	// or a placeholder, and sending it is worse than sending nothing.
	return value.length >= 16 ? value : null;
}

/**
 * A visitor id for this process, minted once and reused.
 *
 * Without one, an unauthenticated InnerTube call from a datacentre address is
 * answered as if nobody asked — which is what the Rust fetcher hit and mints
 * around. This module was making the same call without one.
 *
 * A failed mint is cached rather than retried: if the home page is unreachable
 * the browse endpoint will not be reachable either.
 */
let visitorMint: Promise<string | null> | null = null;
function visitorData(): Promise<string | null> {
	visitorMint ??= (async () => {
		try {
			const response = await fetch(HOME_PAGE, {
				headers: { "user-agent": MINT_USER_AGENT },
			});
			if (!response.ok) return null;
			return scrapeVisitorData(await response.text());
		} catch {
			return null;
		}
	})();
	return visitorMint;
}

/** Mint a fresh visitor id on the next call. For tests, and after a ban. */
export function forgetVisitorData() {
	visitorMint = null;
}

export type InnerTubeClient = (typeof CLIENTS)[number];

/**
 * One InnerTube call, carrying this process's visitor id.
 *
 * Exported for the other endpoints that need the same treatment — the premiere
 * lookup asks `player` — so the minting is not repeated per caller.
 */
export async function innertube(
	endpoint: "browse" | "player" | "next" | "search",
	client: InnerTubeClient,
	body: Json,
): Promise<Json | null> {
	// Injected rather than written into CLIENTS: a visitor id is minted per
	// process and expires, so it is not something to pin in a literal.
	const visitor = await visitorData();
	try {
		const response = await fetch(`${INNERTUBE}/${endpoint}?prettyPrint=false`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"user-agent":
					client.clientName === "IOS"
						? `com.google.ios.youtube/${client.clientVersion} (iPhone16,2; U; CPU iOS 18_2_1 like Mac OS X;)`
						: "Mozilla/5.0",
				// The id goes in the header as well as the context; YouTube
				// checks both.
				...(visitor ? { "x-goog-visitor-id": visitor } : {}),
			},
			signal: AbortSignal.timeout(TIMEOUT_MS),
			body: JSON.stringify({
				context: { client: visitor ? { ...client, visitorData: visitor } : client },
				...body,
			}),
		});
		if (!response.ok) return null;
		return (await response.json()) as Json;
	} catch (error) {
		log.warn(`YouTube ${endpoint} failed (${client.clientName})`, { error });
		return null;
	}
}

function browse(client: InnerTubeClient, body: Json): Promise<Json | null> {
	return innertube("browse", client, body);
}

/**
 * Every video of a playlist, following continuations to the end.
 *
 * Throws when the playlist cannot be read at all — a wrong link, a private
 * playlist, or both clients failing — so callers can tell that apart from a
 * playlist that is genuinely empty.
 */
export async function fetchPlaylist(url: string): Promise<PlaylistListing> {
	const listId = getPlaylistId(url);
	if (!listId) throw new Error(`Not a YouTube playlist URL: ${url}`);

	for (const client of CLIENTS) {
		const first = await browse(client, { browseId: `VL${listId}` });
		if (!first) continue;

		const page = parsePage(first);
		if (!page.videos.length) continue;

		const videos = [...page.videos];
		const seen = new Set(videos.map((video) => video.id));
		let continuation = page.continuation;

		for (let pages = 1; continuation && pages < MAX_PAGES; pages++) {
			const next = await browse(client, { continuation });
			if (!next) break;
			const parsed = parsePage(next);
			if (!parsed.videos.length) break;
			// A continuation token that returns the page it came from would spin
			// until MAX_PAGES; de-duplicating by id ends it at the first repeat.
			const fresh = parsed.videos.filter((video) => !seen.has(video.id));
			if (!fresh.length) break;
			for (const video of fresh) seen.add(video.id);
			videos.push(...fresh);
			continuation = parsed.continuation;
		}

		return { url: playlistUrlOf(listId), title: titleOf(first), videos };
	}

	throw new Error(`Could not read playlist ${listId}`);
}

/**
 * The videos on a page of search results. What is on air or has not begun has
 * no length and is left out, as yt-search does.
 */
export function parseSearch(response: unknown): Page {
	const videos = [
		...(collect(response, "videoRenderer") as Json[]).map(parseClassic),
		...(collect(response, "lockupViewModel") as Json[]).map(parseLockup),
	].filter((video): video is PlaylistVideo => Boolean(video?.title && video.durationInSec));
	return { videos, continuation: continuationOf(response as Json) };
}

/** A page of search results: the first for a `query`, or the one a page before it led to. Null when YouTube did not answer. */
export async function fetchSearchPage(ask: { query: string } | { continuation: string }): Promise<Page | null> {
	// As with mixes, a second try often works where the first was refused
	const response = (await innertube("search", WEB_CLIENT, ask)) ?? (await innertube("search", WEB_CLIENT, ask));
	return response && parseSearch(response);
}

/** The songs in the answer of a mix: the panel beside the player. */
export function parseMix(response: unknown): PlaylistVideo[] {
	return (collect(response, "playlistPanelVideoRenderer") as Json[]).flatMap((renderer) => {
		const id = renderer?.videoId;
		const title = renderer?.title?.simpleText ?? renderer?.title?.runs?.[0]?.text;
		if (typeof id !== "string" || !id || typeof title !== "string") return [];
		const byline = renderer.longBylineText?.runs?.[0];
		return [
			videoOf(
				id,
				title,
				parseDuration(renderer.lengthText?.simpleText ?? renderer.lengthText?.runs?.[0]?.text),
				byline?.text ?? "",
				byline?.navigationEndpoint?.browseEndpoint?.browseId,
				[],
			),
		];
	});
}

/**
 * The mix YouTube makes from a video: about 25 songs that go with it, by its
 * artist and by others. Empty when it has none, or did not answer.
 */
export async function fetchMix(videoId: string): Promise<PlaylistVideo[]> {
	const ask = async () => parseMix(await innertube("next", WEB_CLIENT, { videoId, playlistId: `RD${videoId}` }));
	const songs = await ask();
	// Now and then one request is refused and the next is not
	return songs.length ? songs : ask();
}

/**
 * How long a listing is reused. Shorter than the dashboard's video cache: a
 * playlist's contents change, a video's title does not.
 */
const CACHE_TTL_MS = 30 * 60 * 1000;

const listings = new Map<string, { at: number; listing: PlaylistListing }>();

/**
 * A playlist listing, reusing a recent read of the same playlist.
 *
 * The dashboard previews a link and then queues it, and each of those is a full
 * walk of every continuation page — a ten-thousand entry playlist is a hundred
 * round trips, done twice for one user action. The second read inside the TTL
 * would return what the first one did, so it is not made.
 *
 * Keyed by list id rather than by the URL that was pasted: a watch link
 * carrying `list=` and the playlist link are the same playlist, and the preview
 * and the queueing rarely arrive spelt the same way.
 */
export async function readPlaylist(
	url: string,
	now = Date.now(),
): Promise<PlaylistListing> {
	const listId = getPlaylistId(url);
	if (!listId) throw new Error(`Not a YouTube playlist URL: ${url}`);

	const hit = listings.get(listId);
	if (hit && now - hit.at < CACHE_TTL_MS) return hit.listing;

	const listing = await fetchPlaylist(url);
	for (const [key, entry] of listings) {
		if (now - entry.at >= CACHE_TTL_MS) listings.delete(key);
	}
	listings.set(listId, { at: now, listing });
	return listing;
}

/** Forget every cached listing. For tests, and for a manual cache clear. */
export function forgetPlaylists() {
	listings.clear();
}
