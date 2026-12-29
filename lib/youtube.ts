import { parseVideoId, Ytdl } from "@distube/ytdl-core";
import fs from "node:fs";
import ytSearch from "yt-search";
import { Memo } from "./memo";
import { logger } from "./log/logger";
import { readSetting } from "./setting";
import { getPlaylistId, isPlaylistUrl, readPlaylist } from "./youtubePlaylist";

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

/** Recent video details, by video ID. Titles and lengths do not change. */
const videoInfos = new Memo<string, YouTubeVideoInfo>(6 * 60 * 60 * 1000, 2000);

/** Forget every cached search and video. For tests and a manual cache clear. */
export function forgetYouTubeLookups() {
	searches.clear();
	videoInfos.clear();
}

export function searchYouTube(query: string): Promise<YouTubeVideo[]> {
	const key = query.trim().replace(/\s+/g, " ").toLowerCase();
	return searches.get(key, () => fetchSearch(query));
}

async function fetchSearch(query: string): Promise<YouTubeVideo[]> {
	try {
		const result = await ytSearch(query);
		// A malformed entry should cost one row, not the whole search
		return result.videos
			.filter((video) => video && typeof video.title === "string")
			.map(normalizeVideo);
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

/** A video's details if they were looked up lately, without asking YouTube. */
export function cachedVideoDetails(url: string): YouTubeVideo | null {
	const id = parseVideoId(url) ?? url;
	return videoInfos.peek(id)?.video_details ?? null;
}

async function fetchVideoInfo(url: string): Promise<YouTubeVideoInfo> {
	const info = await getYtdl().getInfo(url);
	const details = info.videoDetails;
	const channelId = details.author.id;
	return {
		video_details: {
			id: details.id,
			url: `${WATCH_URL}${details.id}`,
			title: details.title,
			durationInSec: details.lengthSeconds,
			ageRestricted: details.isAgeRestricted === true,
			channel: {
				name: details.author.name,
				url:
					details.author.url ||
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
