import { parseVideoId, Ytdl } from "@distube/ytdl-core";
import fs from "node:fs";
import ytSearch from "yt-search";
import { Memo } from "./memo";
import { logger } from "./log/logger";
import { readSetting } from "./setting";
import { fetchMix, getPlaylistId, isPlaylistUrl, readPlaylist } from "./youtubePlaylist";

const log = logger("download");

export { getPlaylistId };

export interface YouTubeChannel {
	name: string;
	url: string;
}

export interface YouTubeThumbnail {
	url: string;
}

export interface YouTubeVideo {
	id: string;
	url: string;
	title: string;
	durationInSec: number;
	channel: YouTubeChannel;
	thumbnails: YouTubeThumbnail[];
	/** How long ago it was uploaded, as search shows it ("3 weeks ago"). */
	ago?: string;
	/** YouTube marks it as for adults; only known from a video's own details, not from search. */
	ageRestricted?: boolean;
	/** It is on air now, with no end yet; only known from a video's own details, as above. */
	live?: boolean;
	/** A livestream or premiere that has not begun; known as above. */
	upcoming?: boolean;
}

export interface YouTubePlaylist {
	url: string;
	title: string;
	videos: YouTubeVideo[];
}

export interface YouTubeVideoInfo {
	video_details: YouTubeVideo;
}

const WATCH_URL = "https://www.youtube.com/watch?v=";

let client: Ytdl | undefined;

/**
 * The cookie header for data/cookies.json, or undefined without one.
 *
 * The file holds a browser export: an array of `{ name, value }` objects, as
 * v4's createAgent took. v5 wants a `Cookie` header or a Netscape export, so
 * the array is joined into a header and a string is passed through as is.
 */
function readCookie(): string | undefined {
	if (!readSetting().USE_COOKIES) return;
	try {
		const cookies: unknown = JSON.parse(
			fs.readFileSync(`${process.cwd()}/data/cookies.json`, "utf8"),
		);
		if (typeof cookies === "string") return cookies;
		if (Array.isArray(cookies)) {
			return cookies
				.filter(cookie => cookie?.name && cookie.value !== undefined)
				.map(cookie => `${cookie.name}=${cookie.value}`)
				.join("; ");
		}
	} catch {
		// Without the error, which can quote part of a cookie
		log.warn("USE_COOKIES is on, but data/cookies.json could not be read; going on without cookies");
	}
}

/** The one ytdl session, made on first use so cookies are read once. */
export function getYtdl(): Ytdl {
	client ??= new Ytdl({ cookie: readCookie() });
	return client;
}

function normalizeVideo(video: {
	videoId: string;
	title: string;
	seconds?: number;
	duration?: { seconds?: number };
	author?: { name?: string; url?: string };
	thumbnail?: string;
	image?: string;
	ago?: string;
}): YouTubeVideo {
	const id = video.videoId;
	const channelName = video.author?.name ?? "";
	return {
		id,
		url: `${WATCH_URL}${id}`,
		title: video.title,
		durationInSec: video.seconds ?? video.duration?.seconds ?? 0,
		channel: {
			name: channelName,
			url: video.author?.url ?? "",
		},
		thumbnails: [video.thumbnail ?? video.image]
			.filter((url): url is string => Boolean(url))
			.map(url => ({ url })),
		ago: video.ago || undefined,
	};
}

/** Whether two links are of the same video. False when either is missing. */
export function sameVideo(a: string | undefined, b: string | undefined) {
	if (!a || !b) return false;
	return a === b || (getYouTubeVideoId(a) ?? a) === (getYouTubeVideoId(b) ?? b);
}

export function getYouTubeVideoId(url: string): string | null {
	return parseVideoId(url) ?? null;
}

/**
 * Whether `url` is a link to one YouTube video.
 *
 * parseVideoId also accepts a bare 11-character ID, which v4's validateURL did
 * not. Search text such as "nevergonnag" would then be played as a video, so
 * only something that parses as a URL counts.
 */
export function isYouTubeVideo(url: string): boolean {
	if (!URL.canParse(url)) return false;
	return parseVideoId(url) !== undefined;
}

export function isYouTubePlaylist(url: string): boolean {
	return isPlaylistUrl(url);
}

export function isYouTubeUrl(url: string): boolean {
	return isYouTubeVideo(url) || isYouTubePlaylist(url);
}

/**
 * Recent searches, by query. The dashboard searches as it is typed into and
 * then often searches the same words again on submit, the radio searches the
 * same seed every time the suggestions panel refreshes, and each search is a
 * full YouTube results page. An empty answer is what a failed search returns,
 * so it is not kept.
 */
const searches = new Memo<string, YouTubeVideo[]>(
	10 * 60 * 1000,
	500,
	(videos) => videos.length === 0,
);

/**
 * Recent video details, by video ID. Titles and lengths do not change, but
 * a livestream begins and ends, so one is asked about again soon. An
 * answer without a title is not kept, so the next one to ask tries again.
 */
const videoInfos = new Memo<string, YouTubeVideoInfo>(
	({ video_details: { live, upcoming } }) => (live || upcoming ? 5 * 60 * 1000 : 6 * 60 * 60 * 1000),
	2000,
	(info) => !info.video_details.title,
);

interface VideoNames {
	title: string;
	channel: YouTubeChannel;
}

/** Title and channel of the videos searches found lately, by video ID. */
const foundNames = new Memo<string, VideoNames>(60 * 60 * 1000, 2000);

/**
 * Recent mixes, by the video they were made from. The suggestions panel asks
 * for the same ones each time the queue changes.
 */
const mixes = new Memo<string, YouTubeVideo[]>(60 * 60 * 1000, 300, (videos) => videos.length === 0);

/** Songs that YouTube says go with a video, best first. Empty when it has none, or did not answer. */
export function getYouTubeMix(id: string): Promise<YouTubeVideo[]> {
	return mixes.get(id, async () => {
		const videos = (await fetchMix(id)).filter((video) => video.id !== id);
		for (const { id, title, channel } of videos) {
			if (channel.name) foundNames.set(id, { title, channel });
		}
		return videos;
	});
}

/** Forget every cached search and video. For tests and a manual cache clear. */
export function forgetYouTubeLookups() {
	searches.clear();
	mixes.clear();
	videoInfos.clear();
	foundNames.clear();
}

export function searchYouTube(query: string): Promise<YouTubeVideo[]> {
	const key = query.trim().replace(/\s+/g, " ").toLowerCase();
	return searches.get(key, () => fetchSearch(query));
}

async function fetchSearch(query: string): Promise<YouTubeVideo[]> {
	try {
		const result = await ytSearch(query);
		// A malformed entry should cost one row, not the whole search
		const videos = result.videos
			.filter((video) => video && typeof video.title === "string")
			.map(normalizeVideo);
		for (const { id, title, channel } of videos) {
			if (title && channel.name) foundNames.set(id, { title, channel });
		}
		return videos;
	} catch (error) {
		// yt-search throws while parsing some result pages, where a non-string
		// title reaches .trim() inside its own parser and so cannot be guarded
		// against beforehand. The dashboard searches on every keystroke, so one
		// bad page must not take the request down with it.
		log.error(`YouTube search failed for "${query}"`, { error });
		return [];
	}
}

export async function getYouTubePlaylist(
	url: string,
): Promise<YouTubePlaylist> {
	return await readPlaylist(url);
}

/**
 * A video's details. Cached by video ID, so the same video asked for as a
 * short link and as a watch link is fetched once: each fetch is several
 * requests to YouTube, and playing, the suggestions panel and the radio all
 * ask about the track that is on.
 */
export function getYouTubeVideoInfo(url: string): Promise<YouTubeVideoInfo> {
	const id = parseVideoId(url) ?? url;
	return videoInfos.get(id, () => fetchVideoInfo(url));
}

/**
 * A video's title if its details were looked up lately, without asking
 * YouTube: for checks that cannot wait, such as arming the next track.
 */
export function cachedVideoTitle(url: string): string | null {
	const id = parseVideoId(url) ?? url;
	return videoInfos.peek(id)?.video_details.title ?? null;
}

/** A video's title and channel if they were seen lately, without asking YouTube. */
export function seenVideoNames(url: string): { title: string; channel: string } | null {
	const id = parseVideoId(url) ?? url;
	const names = foundNames.peek(id) ?? videoInfos.peek(id)?.video_details;
	return names?.title ? { title: names.title, channel: names.channel?.name ?? "" } : null;
}

/** A video's details if they were looked up lately, without asking YouTube. */
export function cachedVideoDetails(url: string): YouTubeVideo | null {
	const id = parseVideoId(url) ?? url;
	return videoInfos.peek(id)?.video_details ?? null;
}

/**
 * A video's title and channel from YouTube's oEmbed endpoint, which sites use
 * to show a link: public, and no player is asked for. The title is the one its
 * uploader wrote, while a player may answer with a translated one, or with
 * YouTube Music's, which can be that of another take.
 * Null when it says nothing.
 */
async function fetchNames(id: string): Promise<VideoNames | null> {
	try {
		const link = encodeURIComponent(`${WATCH_URL}${id}`);
		const response = await fetch(`https://www.youtube.com/oembed?format=json&url=${link}`, {
			signal: AbortSignal.timeout(5_000),
		});
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const { title, author_name, author_url } = (await response.json()) as Record<string, unknown>;
		if (typeof title !== "string" || !title) return null;
		return {
			title,
			channel: {
				name: typeof author_name === "string" ? author_name : "",
				url: typeof author_url === "string" ? author_url : "",
			},
		};
	} catch (error) {
		// Some videos may not be shown on other sites; their details have a title as a rule
		log.debug(`Could not look up the title of ${id}`, { error });
		return null;
	}
}

async function fetchVideoInfo(url: string): Promise<YouTubeVideoInfo> {
	const id = parseVideoId(url);
	const [info, original] = await Promise.all([getYtdl().getInfo(url), id ? fetchNames(id) : null]);
	const details = info.videoDetails;
	const channelId = details.author.id;
	// YouTube's TV client, which ytdl-core turns to when the others are
	// refused, answers without title and author. ytdl-core then takes them from
	// the web client, but a machine YouTube distrusts is refused there as well.
	const names = original ?? foundNames.peek(details.id);
	return {
		video_details: {
			id: details.id,
			url: `${WATCH_URL}${details.id}`,
			// "水平線", not "Suiheisen (Live at NISSAN STADIUM, 2026)" as YouTube Music calls that music video
			title: original?.title || details.title || names?.title || "",
			durationInSec: details.lengthSeconds,
			ageRestricted: details.isAgeRestricted === true,
			live: details.isLive === true,
			upcoming: details.isUpcoming === true,
			channel: {
				name: details.author.name || names?.channel.name || "",
				url:
					details.author.url ||
					names?.channel.url ||
					(channelId
						? `https://www.youtube.com/channel/${channelId}`
						: ""),
			},
			thumbnails: details.thumbnails.map(thumbnail => ({
				url: thumbnail.url,
			})),
		},
	};
}
