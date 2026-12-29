import z from "zod";
import { cleanChannel, guessTitle, loosely, normalize, type TitleGuess } from "./songTitle";

/**
 * Matching a YouTube video to a song in MusicBrainz: what to ask, how the
 * answers read, and which one is the song. Pure; lib/songInfo.ts fetches and
 * keeps.
 *
 * A wrong match is worse than none: it would show another song's name, and
 * teach the radio the wrong artist. So a match needs the title and the artist
 * to agree, and the length where either agrees only in part.
 */

/** A video to match, as the player knows it. */
export interface SongQuery {
	/** YouTube video id. */
	id: string;
	title: string;
	channel?: string;
	durationInSec?: number;
}

/** A song as MusicBrainz has it. */
export interface SongInfo {
	/** MusicBrainz recording id. */
	recording: string;
	title: string;
	/** Everyone credited, as printed on the release: "A feat. B". */
	artist: string;
	/** The first credited artist's MusicBrainz id: who the song is by. */
	artistId: string;
	/** Other names of that artist, such as in another script. */
	artistNames: string[];
	album?: string;
	/** Release group whose cover fits it. */
	albumId?: string;
	year?: number;
	/**
	 * The video is a cover, live take, remix or the like of this song, so it
	 * may be by someone else and sound different.
	 */
	altered?: boolean;
}

/** A song an artist brought out lately. */
export interface NewRelease {
	title: string;
	artist: string;
	/** "2026-12-01"; only songs whose day is known. */
	date: string;
}

// ---- What to ask ----

/** Text for inside a quoted Lucene phrase. */
function phrase(text: string) {
	return `"${text.replace(/["\\]/g, " ").replace(/\s+/g, " ").trim()}"`;
}

/** Any of the words, so "Kenshi Yonezu 米津玄師" finds an artist known by either. */
function words(text: string) {
	const plain = text.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
	// Lowercase, as AND, OR and NOT in capitals are orders to the search
	return plain ? `(${plain.toLowerCase()})` : null;
}

/** Most searches spent on one video. */
const MAX_SEARCHES = 3;

/** The searches for a video, best first. */
export function searchesFor(song: SongQuery): string[] {
	const searches: string[] = [];
	for (const guess of guessTitle(song.title, song.channel)) {
		const track = plainTitle(guess.track);
		const artist = guess.artist && words(guess.artist);
		// A title alone would match songs by anyone
		if (!normalize(track) || !artist) continue;
		searches.push(`recording:${phrase(track)} AND artist:${artist}`);
	}
	return [...new Set(searches)].slice(0, MAX_SEARCHES);
}

/** The songs an artist first released between two days ("2026-07-01"). */
export function newSongsQuery(artistId: string, from: string, to: string) {
	return `arid:${artistId} AND firstreleasedate:[${from} TO ${to}] AND status:official`;
}

// ---- Reading the answers ----

const creditSchema = z.object({
	name: z.string().nullish(),
	joinphrase: z.string().nullish(),
	artist: z.object({
		id: z.string(),
		name: z.string(),
		"sort-name": z.string().nullish(),
		aliases: z.array(z.object({ name: z.string(), primary: z.boolean().nullish() })).nullish(),
	}),
});

const releaseSchema = z.object({
	title: z.string().nullish(),
	status: z.string().nullish(),
	date: z.string().nullish(),
	"release-group": z
		.object({
			id: z.string(),
			"primary-type": z.string().nullish(),
			"secondary-types": z.array(z.string()).nullish(),
		})
		.nullish(),
});

const recordingSchema = z.object({
	id: z.string(),
	title: z.string(),
	length: z.number().nullish(),
	disambiguation: z.string().nullish(),
	"first-release-date": z.string().nullish(),
	"artist-credit": z.array(creditSchema).min(1),
	releases: z.array(releaseSchema).nullish(),
});
export type Recording = z.infer<typeof recordingSchema>;

/** The recordings in a search's answer; ones in an unknown shape are left out. Null when none of it makes sense. */
export function readRecordings(answer: unknown): Recording[] | null {
	const list = z.object({ recordings: z.array(z.unknown()) }).safeParse(answer);
	if (!list.success) return null;
	return list.data.recordings.flatMap((item) => {
		const recording = recordingSchema.safeParse(item);
		return recording.success ? [recording.data] : [];
	});
}

const genresSchema = z.object({
	genres: z.array(z.object({ name: z.string(), count: z.number().nullish() })),
});

const MAX_GENRES = 5;

/** An artist's genres, the most agreed on first. Null when the answer makes no sense. */
export function readGenres(answer: unknown): string[] | null {
	const read = genresSchema.safeParse(answer);
	if (!read.success) return null;
	return read.data.genres
		.sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
		.slice(0, MAX_GENRES)
		.map((genre) => genre.name);
}

function creditText(recording: Recording) {
	return recording["artist-credit"]
		.map((credit) => `${credit.name || credit.artist.name}${credit.joinphrase ?? ""}`)
		.join("")
		.trim();
}

/** Every name the credited artists go by. */
function artistNames(recording: Recording): string[] {
	return recording["artist-credit"].flatMap(({ name, artist }) => [
		...(name ? [name] : []),
		artist.name,
		...(artist["sort-name"] ? [artist["sort-name"]] : []),
		...(artist.aliases ?? []).map((alias) => alias.name),
	]);
}

// ---- Matching ----

/** Words for a take of a song that is not the record itself. */
const ALTERED =
	/\b(cover(ed)?|live|remix|karaoke|instrumental|nightcore|sped up|speed up|slowed|reverb|8d|acoustic|mashup|piano ver(sion)?|off vocal)\b|歌ってみた|弾いてみた|カラオケ|カバー|ライブ|翻唱|伴奏|現場|커버|라이브|노래방/i;
const COVER = /\bcover(ed)?\b|歌ってみた|弾いてみた|カバー|翻唱|커버/i;

/** Whether a title says it is a cover, live take, remix or the like. */
export function looksAltered(title: string) {
	return ALTERED.test(title);
}

/** Whether a title says someone else sings or plays it. */
export function looksLikeCover(title: string) {
	return COVER.test(title);
}

/** "Song (Live at X)" as "Song"; a title that is all brackets stays. */
function plainTitle(title: string) {
	const plain = title.replace(/\s*[([（【][^)\]）】]*[)\]）】]\s*/g, " ").trim();
	return plain || title;
}

/** Below this a recording is not the song. */
const MIN_SCORE = 5;

/**
 * How well a recording fits a video, or 0 when it is not the song. The title
 * and artist must both agree with one reading of the video's title; the channel
 * may stand for the artist.
 */
export function scoreRecording(recording: Recording, song: SongQuery, guesses: TitleGuess[]): number {
	const names = artistNames(recording);
	const channel = song.channel ? cleanChannel(song.channel) : "";
	const byArtist = (text: string) => Math.max(0, ...names.map((name) => loosely(name, text)));
	const fromChannel = channel ? byArtist(channel) : 0;

	let named = 0;
	for (const guess of guesses) {
		const title = Math.max(
			loosely(plainTitle(recording.title), plainTitle(guess.track)),
			loosely(recording.title, guess.track),
		);
		const artist = Math.max(guess.artist ? byArtist(guess.artist) : 0, fromChannel);
		if (!title || !artist) continue;
		named = Math.max(named, title * 2 + artist);
	}
	if (!named) return 0;

	let score = named;
	const off =
		song.durationInSec && recording.length ? Math.abs(recording.length / 1000 - song.durationInSec) : null;
	if (off !== null) {
		if (off <= 4) score += 2;
		else if (off <= 15) score += 1;
		// A video may have an intro or an outro, but rarely a minute of it
		else if (off > 90) score -= 2;
	}
	// "Lemon" is in "Lemonade" too: a part of a title needs the length to agree
	if (named < 5 && (off === null || off > 15)) return 0;
	// Another take of the song than the video, where its own title says so
	const take = `${recording.title} ${recording.disambiguation ?? ""}`;
	if (looksAltered(take) !== looksAltered(song.title)) score -= 1.5;
	if (recording.releases?.some((release) => release.status === "Official")) score += 0.5;
	return score;
}

function dateOf(recording: Recording) {
	// Without a date it goes after every one that has one
	return recording["first-release-date"] || "9999";
}

/** The recording a video is, or null when none fits. Of equal ones, the first released. */
export function pickRecording(recordings: Recording[], song: SongQuery): Recording | null {
	const guesses = guessTitle(song.title, song.channel);
	let best: { recording: Recording; score: number } | null = null;
	for (const recording of recordings) {
		const score = scoreRecording(recording, song, guesses);
		if (score < MIN_SCORE) continue;
		if (
			!best ||
			score > best.score ||
			(score === best.score && dateOf(recording) < dateOf(best.recording))
		) {
			best = { recording, score };
		}
	}
	return best?.recording ?? null;
}

const TYPE_ORDER = ["Album", "EP", "Single"];

/** The release a song is best known from: its first official album, else EP, else single. No compilations or live albums. */
function homeRelease(recording: Recording) {
	const fitting = (recording.releases ?? []).flatMap((release) => {
		const group = release["release-group"];
		const type = TYPE_ORDER.indexOf(group?.["primary-type"] ?? "");
		if (!group || !release.title || type < 0) return [];
		if (release.status !== "Official" || group["secondary-types"]?.length) return [];
		return [{ title: release.title, id: group.id, type, date: release.date || "9999" }];
	});
	return fitting.sort((a, b) => a.type - b.type || a.date.localeCompare(b.date))[0];
}

/** Most other names of an artist that are kept. */
const MAX_NAMES = 4;

/** A matched recording as the bot keeps it. */
export function toSongInfo(recording: Recording, song: SongQuery): SongInfo {
	const [first] = recording["artist-credit"];
	const artist = creditText(recording);
	const release = homeRelease(recording);
	const year = Number(recording["first-release-date"]?.slice(0, 4)) || undefined;
	const seen = new Set([normalize(artist)]);
	const others = [
		first!.artist.name,
		// The names an artist goes by in each language, before nicknames
		...(first!.artist.aliases ?? []).filter((alias) => alias.primary).map((alias) => alias.name),
	].filter((name) => {
		const key = normalize(name);
		if (!key || seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	return {
		recording: recording.id,
		title: recording.title,
		artist,
		artistId: first!.artist.id,
		artistNames: others.slice(0, MAX_NAMES),
		...(release ? { album: release.title, albumId: release.id } : {}),
		...(year ? { year } : {}),
		...(looksAltered(song.title) ? { altered: true } : {}),
	};
}

/** The names to look a song up by elsewhere, best first. */
export function namesOf(info: SongInfo): TitleGuess[] {
	return [info.artist, ...info.artistNames.slice(0, 2)].map((artist) => ({
		track: plainTitle(info.title),
		artist,
	}));
}

/** The same song gives the same key, whoever uploaded it and whichever take it is. */
export function workKey(info: SongInfo) {
	return `${normalize(plainTitle(info.title))}|${info.artistId}`;
}

/** What an artist first released in an answer to {@link newSongsQuery}, newest first, one per title. */
export function toNewReleases(recordings: Recording[], artistId: string): NewRelease[] {
	const seen = new Set<string>();
	return recordings
		.filter(
			(recording) =>
				recording["artist-credit"][0]!.artist.id === artistId &&
				/^\d{4}-\d{2}-\d{2}$/.test(recording["first-release-date"] ?? "") &&
				!looksAltered(`${recording.title} ${recording.disambiguation ?? ""}`),
		)
		.sort((a, b) => dateOf(b).localeCompare(dateOf(a)))
		.flatMap((recording) => {
			const title = plainTitle(recording.title);
			const key = normalize(title);
			if (!key || seen.has(key)) return [];
			seen.add(key);
			return [{ title, artist: recording["artist-credit"][0]!.artist.name, date: recording["first-release-date"]! }];
		});
}
