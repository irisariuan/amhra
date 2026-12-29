import { parseVideoId } from "@distube/ytdl-core";
import { getLyrics, LRCLIB, lyricsForQuery, lyricsForTrack, normalize, type Lyrics } from "./lyrics";
import {
	captionLabel,
	captionLyrics,
	listCaptions,
	musicLyrics,
	searchMusicLyrics,
	type CaptionTrack,
} from "./youtubeLyrics";
import { logger } from "./log/logger";

const log = logger("player");

/**
 * All the places a song's lyrics can come from, and which to show.
 *
 * LRCLIB and YouTube Music are asked for their words at once. Of the subtitles
 * only the list is asked for, as a video can have dozens and YouTube soon
 * refuses someone who takes them all; each is read when it is chosen.
 */
export interface LyricsSource {
	/** `lrclib`, `youtube-music`, or `captions:` and YouTube's name for the subtitles */
	id: string;
	kind: "lrclib" | "youtube-music" | "captions";
	/** Whether its lines follow the song */
	synced: boolean;
	/** The rest is for subtitles. A language code, such as `pt-BR` */
	language?: string;
	/** What the uploader called them */
	label?: string | null;
	/** Made by YouTube's speech recognition, so often wrong */
	auto?: boolean;
}

export interface FoundLyrics {
	/** Every source that has this song */
	sources: LyricsSource[];
	/** The one `lyrics` is from; null when there is none */
	source: string | null;
	lyrics: Lyrics | null;
}

export interface LyricsTrack {
	url: string;
	title: string;
	channel?: string;
	durationInSec?: number;
}

const MUSIC = "youtube-music";
/** The links to subtitles stop working after some 6 hours */
const CAPTIONS_TTL = 4 * 60 * 60 * 1000;

const hasWords = (lyrics: Lyrics | null) => Boolean(lyrics && (lyrics.plain || lyrics.synced));

const captionsId = (track: CaptionTrack) => `captions:${track.id}`;

/** None when YouTube refuses to say, which is remembered for a while so that it is not asked at every switch. */
async function captionsOf(videoId: string): Promise<CaptionTrack[]> {
	const tracks = await getLyrics<CaptionTrack[]>(
		`captions:${videoId}`,
		() =>
			listCaptions(videoId).then(
				(tracks) => (tracks.length ? tracks : null),
				(error) => {
					log.warn(`Could not list the subtitles of ${videoId}`, { error });
					return null;
				},
			),
		CAPTIONS_TTL,
	);
	return tracks ?? [];
}

/** Uploaded subtitles before automatic ones, and the language that is sung first. */
export function orderCaptions(tracks: CaptionTrack[]): CaptionTrack[] {
	const sung = tracks.find((track) => track.auto)?.language.split("-")[0];
	const rank = (track: CaptionTrack) => (track.auto ? 2 : track.language.split("-")[0] === sung ? 0 : 1);
	return [...tracks].sort((a, b) => rank(a) - rank(b));
}

/** Which to show when nobody chose: lines that follow the song first, and what was heard by a machine last. */
export function defaultSource(sources: LyricsSource[]): string | null {
	const words = sources.filter((source) => source.kind !== "captions");
	return (words.find((source) => source.synced) ?? words[0] ?? sources[0])?.id ?? null;
}

function gather(direct: [id: "lrclib" | "youtube-music", result: PromiseSettledResult<Lyrics | null>][], tracks: CaptionTrack[]) {
	const found = new Map<string, Lyrics>();
	const sources: LyricsSource[] = [];
	for (const [id, result] of direct) {
		const lyrics = result.status === "fulfilled" ? result.value : null;
		if (!lyrics || !hasWords(lyrics)) continue;
		found.set(id, lyrics);
		sources.push({ id, kind: id, synced: Boolean(lyrics.synced) });
	}
	for (const track of tracks) {
		sources.push({
			id: captionsId(track),
			kind: "captions",
			synced: true,
			language: track.language,
			label: captionLabel(track),
			auto: track.auto,
		});
	}
	return { found, sources };
}

/** With nothing found, an instrumental or a service that is down is worth telling apart from no lyrics. */
function nothing(lrclib: PromiseSettledResult<Lyrics | null>): FoundLyrics {
	if (lrclib.status === "rejected") throw lrclib.reason;
	return { sources: [], source: null, lyrics: lrclib.value };
}

/**
 * The lyrics of a playing track, from the `wanted` source if it has them, and
 * every other source that does.
 */
export async function findTrackLyrics(track: LyricsTrack, wanted?: string | null): Promise<FoundLyrics> {
	const videoId = parseVideoId(track.url);
	const [lrclib, music, captions] = await Promise.allSettled([
		lyricsForTrack(track),
		videoId ? getLyrics(`${MUSIC}:${videoId}`, () => musicLyrics(videoId)) : null,
		videoId ? captionsOf(videoId) : [],
	]);
	const tracks = captions.status === "fulfilled" ? orderCaptions(captions.value) : [];
	const { found, sources } = gather([[LRCLIB, lrclib], [MUSIC, music]], tracks);
	// LRCLIB knows it has no words; what a machine heard in it is still there to choose
	const wordless = lrclib.status === "fulfilled" && lrclib.value?.instrumental && !found.size && tracks.every((t) => t.auto);
	const source = sources.find((source) => source.id === wanted)?.id ?? (wordless ? null : defaultSource(sources));
	if (!source) return { ...nothing(lrclib), sources };

	const chosen = tracks.find((track) => captionsId(track) === source);
	const lyrics = chosen
		? await getLyrics(`${source}:${videoId}`, () => captionLyrics(chosen, track))
		: (found.get(source) ?? null);
	return { sources, source, lyrics };
}

/** Lyrics for text someone typed, for when the automatic match is wrong. */
export async function findQueryLyrics(text: string, durationInSec?: number, wanted?: string | null): Promise<FoundLyrics> {
	const [lrclib, music] = await Promise.allSettled([
		lyricsForQuery(text, durationInSec),
		getLyrics(`${MUSIC}:q:${normalize(text)}:${durationInSec ?? ""}`, () => searchMusicLyrics(text.trim(), durationInSec)),
	]);
	const { found, sources } = gather([[LRCLIB, lrclib], [MUSIC, music]], []);
	const source = sources.find((source) => source.id === wanted)?.id ?? defaultSource(sources);
	if (!source) return nothing(lrclib);
	return { sources, source, lyrics: found.get(source) ?? null };
}

/**
 * Words to judge a song by, from the first source that has any. One is asked
 * after another, since whoever asks waits only a few seconds, and subtitles
 * can take longer. What a machine heard is left out.
 */
export async function wordsOfTrack(track: LyricsTrack): Promise<Lyrics | null> {
	const videoId = parseVideoId(track.url);
	const lrclib = await lyricsForTrack(track).catch(() => null);
	if (lrclib || !videoId) return lrclib;
	const music = await getLyrics(`${MUSIC}:${videoId}`, () => musicLyrics(videoId)).catch(() => null);
	if (music) return music;
	const subtitles = orderCaptions(await captionsOf(videoId)).find((track) => !track.auto);
	return subtitles
		? getLyrics(`${captionsId(subtitles)}:${videoId}`, () => captionLyrics(subtitles, track)).catch(() => null)
		: null;
}
