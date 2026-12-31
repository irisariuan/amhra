import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { LyricLine, Lyrics } from "./lyrics";
import { Memo } from "./memo";
import { cleanChannel, loosely, normalize, stripFeat, stripNoise, type TitleGuess } from "./songTitle";
import { cacheDir } from "./voice/cache";
import { nativeFetchBin } from "./voice/nativeFetch";
import { proxyList } from "./voice/proxyStore";

/**
 * Lyrics from YouTube itself: the ones YouTube Music shows for a song (from
 * Musixmatch, LyricFind and others), and the video's own subtitles.
 *
 * YouTube Music's own address is not needed: www.youtube.com answers the same
 * calls for its clients. The web client keeps the empty lines between verses;
 * the Android one has the times, when there are any.
 */

const INNERTUBE = "https://www.youtube.com/youtubei/v1";
const TIMEOUT_MS = 8000;
/** The fetcher may have to be refused first, and then ask again over QUIC */
const CAPTIONS_TIMEOUT_MS = 15_000;

const WEB_MUSIC = { clientName: "WEB_REMIX", clientVersion: "1.20261201.01.00", hl: "en" };
const ANDROID_MUSIC = { clientName: "ANDROID_MUSIC", clientVersion: "7.21.50", hl: "en" };
/** The first of the fetcher's clients (rust/amhra-fetch/src/profiles.json) */
const VISIONOS = {
	clientName: "VISIONOS",
	clientVersion: "1.02",
	deviceMake: "Apple",
	deviceModel: "RealityDevice17,1",
	osName: "visionOS",
	osVersion: "26.5.23O471",
	hl: "en",
	gl: "US",
};
/** "Songs" only, as picked above YouTube Music's search results */
const SONGS_ONLY = "EgWKAQIIAWoKEAkQBRAKEAMQBA==";

type Json = unknown;

async function ask(endpoint: string, client: object, body: object): Promise<Json> {
	const res = await fetch(`${INNERTUBE}/${endpoint}?prettyPrint=false`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ ...body, context: { client } }),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!res.ok) throw new Error(`YouTube ${endpoint} responded ${res.status}`);
	return res.json();
}

/** Every value under `key`, at any depth: the answers nest deeply, and move. */
function* find(value: Json, key: string): Generator<any> {
	if (Array.isArray(value)) {
		for (const item of value) yield* find(item, key);
	} else if (value && typeof value === "object") {
		for (const [name, inner] of Object.entries(value)) {
			if (name === key) yield inner;
			yield* find(inner, key);
		}
	}
}

const first = (value: Json, key: string) => find(value, key).next().value;

interface Run {
	text: string;
	navigationEndpoint?: { browseEndpoint?: { browseId?: string } };
}
const runsOf = (text: any): Run[] => text?.runs ?? [];
const textOf = (text: any) => runsOf(text).map((run) => run.text).join("");
const seconds = (clock: string) => clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);

// ---- YouTube Music ----

/** A song's name and artist, as YouTube Music has them. */
export type MusicName = Required<TitleGuess>;

interface MusicSong {
	videoId: string;
	title: string;
	artist: string;
	/** Their channels, which stay the same whatever language a name is in */
	artistIds: string[];
	durationInSec: number | null;
}

function songFrom(videoId: string, title: string, line: Run[]): MusicSong {
	const artists = line.filter((run) => run.navigationEndpoint?.browseEndpoint?.browseId?.startsWith("UC"));
	const clock = line.map((run) => run.text).find((text) => /^\d+(:\d\d)+$/.test(text));
	return {
		videoId,
		title,
		artist: artists.map((run) => run.text).join(", ") || cleanChannel(line[0]?.text ?? ""),
		artistIds: artists.map((run) => run.navigationEndpoint!.browseEndpoint!.browseId!),
		durationInSec: clock ? seconds(clock) : null,
	};
}

/** What YouTube Music calls a video, and where its lyrics are, if it lists any. */
async function musicSong(videoId: string): Promise<{ song: MusicSong; lyricsId: string | null } | null> {
	const next = await ask("next", WEB_MUSIC, { videoId });
	const panel = first(next, "playlistPanelVideoRenderer");
	if (!panel) return null;
	const song = songFrom(videoId, textOf(panel.title), runsOf(panel.longBylineText));
	const clock = textOf(panel.lengthText);
	if (clock) song.durationInSec = seconds(clock);
	const lyricsId = [...find(next, "browseId")].find((id) => typeof id === "string" && id.startsWith("MPLY"));
	return { song, lyricsId: lyricsId ?? null };
}

/**
 * YouTube Music shows a name in the original only to who reads that language: "君の恋人になったら" in Japanese,
 * "Kimino Koibitoni Nattara" elsewhere. These are the ones it was seen to do so for.
 */
const NAME_LANGUAGES = ["ja", "ko", "zh-TW"];
const namesKept = new Memo<string, { names: MusicName[]; complete: boolean }>(60 * 60 * 1000, 500, ({ complete }) => !complete);

/**
 * What YouTube Music calls the song of a video, in the languages above, each name once. None for a video that is
 * not a song's own. `complete` is false when it did not answer for all of them. Never throws.
 */
export function musicNames(videoId: string): Promise<{ names: MusicName[]; complete: boolean }> {
	return namesKept.get(videoId, async () => {
		const answers = await Promise.all(
			NAME_LANGUAGES.map(async (hl) => {
				const next = () => ask("next", { ...WEB_MUSIC, hl }, { videoId });
				// Now and then one request is refused and the next is not
				return next().catch(next).catch(() => null);
			}),
		);
		const names = new Map<string, MusicName>();
		for (const answer of answers) {
			const panel = first(answer, "playlistPanelVideoRenderer");
			const kind = first(panel?.navigationEndpoint, "musicVideoType");
			// Anyone's upload is only called what its uploader wrote, which is known
			if (panel?.videoId !== videoId || !/_(ATV|OMV)$/.test(kind ?? "")) continue;
			const { title, artist } = songFrom(videoId, textOf(panel.title), runsOf(panel.longBylineText));
			// In a language other than its own a record is "倒帶 - Dao Dai". A music video's title can start with the artist
			const track = kind.endsWith("_ATV") ? title.replace(/(?<=\S)\s+-\s+(?:(?!\s-\s).)+$/, "") : title;
			if (track && artist) names.set(`${track}|${artist}`, { track, artist });
		}
		return { names: [...names.values()], complete: answers.every(Boolean) };
	});
}

/** Forget the names above. For tests. */
export const forgetMusicNames = () => namesKept.clear();

/** The songs YouTube Music finds, best first. */
async function searchSongs(query: string): Promise<MusicSong[]> {
	const answer = await ask("search", WEB_MUSIC, { query, params: SONGS_ONLY });
	return [...find(answer, "musicResponsiveListItemRenderer")].flatMap((item) => {
		const columns = [...find(item.flexColumns, "musicResponsiveListItemFlexColumnRenderer")].map((column) => runsOf(column.text));
		const videoId = first(item, "videoId");
		return videoId && columns.length >= 2 ? [songFrom(videoId, columns[0].map((run) => run.text).join(""), columns[1])] : [];
	});
}

/** The words and times of one lyrics page, or null when it says there are none. */
async function lyricsPage(browseId: string): Promise<Pick<Lyrics, "plain" | "synced" | "credit" | "incomplete"> | null> {
	const [web, android] = await Promise.allSettled([
		ask("browse", WEB_MUSIC, { browseId }),
		ask("browse", ANDROID_MUSIC, { browseId }),
	]);
	if (web.status === "rejected" && android.status === "rejected") throw web.reason;
	const shelf = web.status === "fulfilled" ? first(web.value, "musicDescriptionShelfRenderer") : null;
	const model = android.status === "fulfilled" ? first(android.value, "lyricsData") : null;
	const lines: any[] = model?.timedLyricsData ?? [];
	const wordOf = (line: any) => {
		const text = String(line.lyricLine ?? "").trim();
		return text === "♪" ? "" : text;
	};
	const plain = textOf(shelf?.description).replace(/\r/g, "").trim() || lines.map(wordOf).join("\n").trim();
	if (!plain) return null;
	const timed = lines.length > 0 && lines.every((line) => line.cueRange?.startTimeMilliseconds !== undefined);
	const credit = textOf(shelf?.footer) || String(model?.sourceMessage ?? "");
	return {
		plain,
		synced: timed ? lines.map((line) => ({ time: Number(line.cueRange.startTimeMilliseconds), text: wordOf(line) })) : null,
		...(android.status === "rejected" && { incomplete: true }),
		credit: credit.replace(/^Source:\s*/i, "").trim() || null,
	};
}

/** Past this difference, two recordings of a song do not share their times */
const SAME_LENGTH_SEC = 3;

async function lyricsOf(song: MusicSong, lyricsId: string | null, durationInSec?: number | null): Promise<Lyrics | null> {
	const page = lyricsId && (await lyricsPage(lyricsId));
	if (!page) return null;
	const sameLength =
		!durationInSec || !song.durationInSec || Math.abs(song.durationInSec - durationInSec) <= SAME_LENGTH_SEC;
	return {
		id: 0,
		trackName: song.title,
		artistName: song.artist,
		albumName: null,
		duration: song.durationInSec,
		instrumental: false,
		...page,
		synced: sameLength ? page.synced : null,
	};
}

const sameTitle = (a: string, b: string) =>
	normalize(stripFeat(stripNoise(a))) === normalize(stripFeat(stripNoise(b)));

/**
 * YouTube Music's lyrics for a video. A music video often has none while the
 * song itself does, so then the same artist's song of that name is asked; its
 * times are left out when it is not as long as the video.
 */
export async function musicLyrics(videoId: string): Promise<Lyrics | null> {
	const found = await musicSong(videoId);
	if (!found) return null;
	const own = await lyricsOf(found.song, found.lyricsId);
	if (own) return own;
	const { title, artist, artistIds, durationInSec } = found.song;
	// Only an artist's own page tells for sure whose song it is
	if (!artistIds.length) return null;
	const name = stripFeat(stripNoise(title));
	const songs = await searchSongs(`${name} ${artist}`);
	const song = songs.find(
		(song) => song.videoId !== videoId && sameTitle(song.title, title) && song.artistIds.some((id) => artistIds.includes(id)),
	);
	if (!song) return null;
	return lyricsOf(song, (await musicSong(song.videoId))?.lyricsId ?? null, durationInSec);
}

/** YouTube Music's lyrics for text someone typed: the first song it names. */
export async function searchMusicLyrics(text: string, durationInSec?: number): Promise<Lyrics | null> {
	const query = normalize(text);
	// Only signs, such as "!!!": every title would hold it
	if (!query) return null;
	const songs = (await searchSongs(text)).slice(0, 5);
	const named = songs.filter((song) => {
		const title = normalize(stripFeat(stripNoise(song.title)));
		return title && (query.includes(title) || title.includes(query));
	});
	const song = named.find((song) => song.artist.split(", ").some((artist) => loosely(artist, text) > 0)) ?? named[0];
	return song ? lyricsOf(song, (await musicSong(song.videoId))?.lyricsId ?? null, durationInSec) : null;
}

// ---- Subtitles ----

export interface CaptionTrack {
	/** YouTube's name for it, such as `.en`, or `a.en` when made by speech recognition */
	id: string;
	/** A language code, such as `pt-BR` */
	language: string;
	/** As YouTube shows it: the language in English, then what the uploader called it */
	name: string;
	auto: boolean;
	url: string;
}

/** The subtitles in a player answer. */
export function captionTracks(player: Json): CaptionTrack[] {
	const tracks: any[] = first(player, "captionTracks") ?? [];
	return tracks.flatMap((track) =>
		track.vssId && track.languageCode && track.baseUrl
			? [{
					id: track.vssId,
					language: track.languageCode,
					name: textOf(track.name) || track.name?.simpleText || "",
					auto: track.kind === "asr",
					url: track.baseUrl,
				}]
			: [],
	);
}

/** What the uploader called the subtitles, when they gave a name besides the language. */
export function captionLabel({ name, language }: Pick<CaptionTrack, "name" | "language">): string | null {
	const label = name.match(/ - (.+)$/)?.[1].trim();
	return label && label.toLowerCase() !== language.toLowerCase() ? label : null;
}

/** Asks the Rust fetcher, which gets past refusals and uses the proxies. Null when it can't list subtitles. */
function captionsFromFetcher(videoId: string): Promise<CaptionTrack[] | null> {
	// A bare ID can start with a dash
	const args = [`https://www.youtube.com/watch?v=${videoId}`, "--captions", "--quiet", "--cache-dir", cacheDir()];
	const clients = `${process.cwd()}/data/youtube-clients.json`;
	if (existsSync(clients)) args.push("--profiles", clients);
	return new Promise((resolve, reject) => {
		execFile(
			nativeFetchBin.path(),
			args,
			{ timeout: CAPTIONS_TIMEOUT_MS, env: { ...process.env, YOUTUBE_PROXIES: proxyList() }, maxBuffer: 4 * 1024 * 1024 },
			(error, stdout) => {
				let answer: { ok: boolean; captions?: CaptionTrack[]; error?: string } | null = null;
				try {
					answer = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
				} catch {}
				if (answer?.ok) return resolve(answer.captions ?? []);
				if (answer) return reject(new Error(answer.error));
				// An older build does not know --captions, and says how it is used
				if (error?.code === 2) return resolve(null);
				reject(error ?? new Error("amhra-fetch gave no answer"));
			},
		);
	});
}

/** Every set of subtitles a video has. */
export async function listCaptions(videoId: string): Promise<CaptionTrack[]> {
	if (nativeFetchBin.available()) {
		const tracks = await captionsFromFetcher(videoId);
		if (tracks) return tracks;
	}
	// YouTube refuses someone it has given no visitor id
	const visitorData = first(await ask("next", WEB_MUSIC, { videoId }), "visitorData");
	const player: any = await ask("player", { ...VISIONOS, visitorData }, { videoId });
	const { status, reason } = player.playabilityStatus ?? {};
	if (status !== "OK") throw new Error(`YouTube player: ${status} (${reason ?? "no reason"})`);
	return captionTracks(player);
}

/** A stretch without words this long is shown as a gap */
const GAP_MS = 5000;
/** Karaoke subtitles repeat a line at once for each change of colour */
const REPEAT_MS = 500;

/** Lines from YouTube's `json3` subtitles. */
export function captionLines(json: Json): LyricLine[] {
	const events: any[] = (json as any)?.events ?? [];
	const lines: LyricLine[] = [];
	let end = 0;
	const gap = (time: number) => {
		if (lines.length && lines.at(-1)!.text) lines.push({ time, text: "" });
	};
	for (const event of events) {
		if (!event.segs || event.aAppend) continue;
		const text = event.segs
			.map((seg: any) => seg.utf8 ?? "")
			.join("")
			.replace(/[\u200b\u200e\u200f\ufeff]/g, "")
			.replace(/\s+/g, " ")
			.replace(/^[\s♪♫]+|[\s♪♫]+$/g, "");
		const time = event.tStartMs ?? 0;
		// "[Music]" and other sounds are not words
		if (!text || /^\[[^\]]*\]$/.test(text)) {
			gap(time);
			end = Math.max(end, time);
			continue;
		}
		if (time - end >= GAP_MS) gap(end);
		end = Math.max(end, time + (event.dDurationMs ?? 0));
		const last = lines.at(-1);
		if (last && last.text === text && time - last.time < REPEAT_MS) continue;
		lines.push({ time, text });
	}
	return lines.some((line) => line.text) ? lines : [];
}

/** The words of one set of subtitles, or null when it holds none. */
export async function captionLyrics(track: CaptionTrack, song: { title: string; channel?: string }): Promise<Lyrics | null> {
	const url = new URL(track.url);
	if (url.hostname !== "www.youtube.com") throw new Error(`Subtitles at an unknown address: ${url.hostname}`);
	url.searchParams.set("fmt", "json3");
	const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
	if (!res.ok) throw new Error(`YouTube subtitles responded ${res.status}`);
	const synced = captionLines(await res.json());
	if (!synced.length) return null;
	return {
		id: 0,
		trackName: song.title,
		artistName: cleanChannel(song.channel ?? ""),
		albumName: null,
		duration: null,
		instrumental: false,
		plain: synced.map((line) => line.text).join("\n").trim(),
		synced,
		credit: null,
	};
}
