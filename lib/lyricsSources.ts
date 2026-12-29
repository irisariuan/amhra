import { parseVideoId } from "@distube/ytdl-core";
import { FOUND_TTL, getLyrics, LRCLIB, lyricsForQuery, lyricsForTrack, type Lyrics } from "./lyrics";
import { preferredSources, type LyricsPrefs } from "./lyricsChoice";
import { normalize } from "./songTitle";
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
	/** Some sources have not answered yet: ask again for the rest */
	more?: boolean;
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

/** How long the other sources are waited for once there are words to show */
const OTHERS_WAIT_MS = 1500;
/** And when subtitles were picked before, so that others do not show first only to change */
const PICKED_WAIT_MS = 4000;
/** How long subtitles that could not be read are not tried again, unless they are asked for by name */
const UNREAD_TTL = 5 * 60 * 1000;
const INCOMPLETE_TTL = 5 * 60 * 1000;

const musicTtl = (lyrics: Lyrics) => (lyrics.incomplete ? INCOMPLETE_TTL : FOUND_TTL);
const musicOf = (videoId: string) => getLyrics(`${MUSIC}:${videoId}`, () => musicLyrics(videoId), musicTtl);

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

function gather(direct: [id: "lrclib" | "youtube-music", result: PromiseSettledResult<Lyrics | null> | undefined][], tracks: CaptionTrack[]) {
	const found = new Map<string, Lyrics>();
	const sources: LyricsSource[] = [];
	for (const [id, result] of direct) {
		const lyrics = result?.status === "fulfilled" ? result.value : null;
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
function nothing(lrclib: PromiseSettledResult<Lyrics | null> | undefined): FoundLyrics {
	if (!lrclib) return { sources: [], source: null, lyrics: null };
	if (lrclib.status === "rejected") throw lrclib.reason;
	return { sources: [], source: null, lyrics: lrclib.value };
}

/**
 * The lyrics of a playing track, from the `wanted` source if it has them, and
 * every other source that does.
 *
 * Once there are words to show, the rest is given only a moment, as YouTube can
 * take many seconds to refuse; `more` then says that some are still to come.
 * With `patient`, all are waited for. `prefs` say what to show when there is no
 * `wanted`.
 */
export async function findTrackLyrics(
	track: LyricsTrack,
	wanted?: string | null,
	patient = false,
	prefs: LyricsPrefs = {},
): Promise<FoundLyrics> {
	const videoId = parseVideoId(track.url);
	const settled = async <T>(ask: Promise<T>) => (await Promise.allSettled([ask]))[0];
	let lrclib: PromiseSettledResult<Lyrics | null> | undefined;
	let music: PromiseSettledResult<Lyrics | null> | undefined;
	let captions: PromiseSettledResult<CaptionTrack[]> | undefined;
	const asks = [
		settled(lyricsForTrack(track)).then((result) => void (lrclib = result)),
		settled(videoId ? musicOf(videoId) : Promise.resolve(null)).then((result) => void (music = result)),
		settled(videoId ? captionsOf(videoId) : Promise.resolve([])).then((result) => void (captions = result)),
	];
	const everything = Promise.all(asks);
	/** What was asked for has answered, and there is something to show */
	const enough = () => {
		if (wanted?.startsWith("captions:")) return captions?.status === "fulfilled" && captions.value.length > 0;
		if ((wanted === LRCLIB && !lrclib) || (wanted === MUSIC && !music)) return false;
		return [lrclib, music].some((result) => result?.status === "fulfilled" && hasWords(result.value));
	};
	if (!patient) {
		await Promise.race([everything, new Promise<void>((resolve) => asks.forEach((ask) => ask.then(() => enough() && resolve())))]);
		const wait = !wanted && prefs.choice?.kind === "captions" ? PICKED_WAIT_MS : OTHERS_WAIT_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([everything, new Promise((resolve) => (timer = setTimeout(resolve, wait)))]);
		clearTimeout(timer);
	} else await everything;
	return chooseLyrics(track, videoId, wanted, patient, prefs, lrclib, music, captions);
}

async function chooseLyrics(
	track: LyricsTrack,
	videoId: string | undefined,
	wanted: string | null | undefined,
	patient: boolean,
	prefs: LyricsPrefs,
	lrclib: PromiseSettledResult<Lyrics | null> | undefined,
	music: PromiseSettledResult<Lyrics | null> | undefined,
	captions: PromiseSettledResult<CaptionTrack[]> | undefined,
): Promise<FoundLyrics> {
	let more = !lrclib || !music || !captions;
	const tracks = captions?.status === "fulfilled" ? orderCaptions(captions.value) : [];
	const { found, sources } = gather([[LRCLIB, lrclib], [MUSIC, music]], tracks);
	// LRCLIB knows it has no words; what a machine heard in it is still there to choose
	const wordless = lrclib?.status === "fulfilled" && lrclib.value?.instrumental && !found.size && tracks.every((t) => t.auto);
	const read = async (source: string) => {
		const chosen = tracks.find((track) => captionsId(track) === source);
		return chosen
			? getLyrics(`${source}:${videoId}`, () => captionLyrics(chosen, track))
			: (found.get(source) ?? null);
	};
	/**
	 * For what nobody asked for by name: words that are here already do not wait
	 * long for it, and it is not tried again for a while after it failed.
	 */
	const glance = async (source: string): Promise<Lyrics | null> => {
		if (found.has(source)) return read(source);
		const reading = getLyrics<{ lyrics: Lyrics | null }>(
			`glance:${source}:${videoId}`,
			() => read(source).then((lyrics) => ({ lyrics }), () => ({ lyrics: null })),
			({ lyrics }) => (lyrics ? FOUND_TTL : UNREAD_TTL),
		);
		if (patient || !found.size) return (await reading)?.lyrics ?? null;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<"late">((resolve) => (timer = setTimeout(resolve, OTHERS_WAIT_MS, "late")));
		const first = await Promise.race([reading, late]);
		clearTimeout(timer);
		if (first !== "late") return first?.lyrics ?? null;
		more = true;
		return null;
	};
	const answer = (source: string, lyrics: Lyrics | null) => ({ sources, source, lyrics, ...(more && { more }) });

	const asked = sources.find((source) => source.id === wanted)?.id;
	if (asked) return answer(asked, await read(asked));
	const usual = wordless ? null : defaultSource(sources);
	for (const source of wordless ? [] : preferredSources(sources, prefs)) {
		if (source === usual) break;
		// One YouTube won't give is passed over
		const lyrics = await glance(source);
		if (lyrics) return answer(source, lyrics);
	}
	return usual ? answer(usual, await read(usual)) : { ...nothing(lrclib), sources };
}

/** One of a song's sources by its id, for what is remembered of it. */
export async function sourceOf(url: string | null, id: string): Promise<LyricsSource | null> {
	if (id === LRCLIB || id === MUSIC) return { id, kind: id, synced: false };
	const videoId = url && parseVideoId(url);
	if (!videoId) return null;
	return gather([], await captionsOf(videoId)).sources.find((source) => source.id === id) ?? null;
}

/** Whether a song can have lyrics from this source, for what is saved by its name. */
export async function isSourceOf(url: string, source: string): Promise<boolean> {
	return (await sourceOf(url, source)) !== null;
}

/** Lyrics for text someone typed, for when the automatic match is wrong. */
export async function findQueryLyrics(
	text: string,
	durationInSec?: number,
	wanted?: string | null,
	prefs: LyricsPrefs = {},
): Promise<FoundLyrics> {
	const [lrclib, music] = await Promise.allSettled([
		lyricsForQuery(text, durationInSec),
		getLyrics(`${MUSIC}:q:${normalize(text)}:${durationInSec ?? ""}`, () => searchMusicLyrics(text.trim(), durationInSec), musicTtl),
	]);
	const { found, sources } = gather([[LRCLIB, lrclib], [MUSIC, music]], []);
	const source = sources.find((source) => source.id === wanted)?.id ?? preferredSources(sources, prefs)[0] ?? defaultSource(sources);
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
	const lrclib = await lyricsForTrack(track, true).catch(() => null);
	if (lrclib || !videoId) return lrclib;
	const music = await musicOf(videoId).catch(() => null);
	if (music) return music;
	const subtitles = orderCaptions(await captionsOf(videoId)).find((track) => !track.auto);
	return subtitles
		? getLyrics(`${captionsId(subtitles)}:${videoId}`, () => captionLyrics(subtitles, track)).catch(() => null)
		: null;
}
