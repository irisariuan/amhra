import z from "zod";
import { cleanChannel, guessTitle, loosely, normalize, stripNoise, SEPARATORS, type TitleGuess } from "./songTitle";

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
	/** What YouTube Music calls it, such as in its own language where the title is a translation. */
	musicNames?: Required<TitleGuess>[];
}

/** A song as MusicBrainz has it. */
export interface SongInfo {
	/** MusicBrainz recording id. */
	recording: string;
	title: string;
	/** Everyone credited, as printed on the release: "A feat. B". */
	artist: string;
	/** The first one credited: who the song is by. */
	mainArtist: string;
	/** Their MusicBrainz id. */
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
	/** It is that very live take or remix which this tells about, not the song it is of. */
	take?: boolean;
}

/** A song an artist brought out lately. */
export interface NewRelease {
	title: string;
	artist: string;
	/** Other names of the artist, such as in another script. */
	artistNames?: string[];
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

/** Titles in the brackets and quotes that guessTitle leaves alone, with the artist before them. */
const TITLE_IN = /^(.+?)\s*(?:【([^】]+)】|《([^》]+)》|["“]([^"”]+)["”]|(?<=\s)['‘]([^'’]+)['’])/;
const COVERED_BY = /[([（【]?\s*(covered\b.*|cover by\b.*|cover)$/i;

/** Words in brackets that say which take of a song it is or what it is for, which many songs share: not another name of it. */
const WHICH = /\b(from|feat|ft|with|prod|ver|version|take|tour|edit|mix|theme|ost|remaster(ed)?)\b/i;

/** Whether a name is written once in Latin letters and once in others, side by side. In "Official髭男dism" or "Behind the scenes of 夜 in Tokyo" they are parts of one name. */
function inTwoScripts(name: string) {
	if (SEPARATORS.test(name)) return false;
	const words = name.split(/\s+/).map((word) => ({ latin: /\p{Script=Latin}/u.test(word), other: /(?!\p{Script=Latin})\p{L}/u.test(word) }));
	if (words.some(({ latin, other }) => latin && other)) return false;
	const scripts = words.filter(({ latin, other }) => latin || other).map(({ latin }) => latin);
	return scripts.filter((latin, i) => i > 0 && latin !== scripts[i - 1]).length === 1;
}

/** One name written in two scripts as each: "晴天 Sunny Day" and "밤편지(Through the Night)" are two names of a song. */
function spellings(name: string): string[] {
	const inner = [...name.matchAll(/[([（]([^)\]）]+)[)\]）]/g)].map((match) => match[1]!).filter((text) => !looksAltered(text) && !WHICH.test(text));
	const plain = plainTitle(name);
	const latin = plain.replace(/[^\p{Script=Latin}\p{N}\p{P}\s]+/gu, " ").trim();
	const other = plain.replace(/[\p{Script=Latin}\p{N}\p{P}\s]+/gu, " ").trim();
	const split = inTwoScripts(plain) && normalize(latin).length > 1 && normalize(other).length > 1 ? [latin, other] : [];
	return [...new Set([plain, ...split, ...inner])].filter((text) => normalize(text));
}

/** Every way to read a video's title as a song and its artist, best first. */
export function readingsOf(song: SongQuery): Required<TitleGuess>[] {
	const title = song.title.replace(COVERED_BY, "").trim() || song.title;
	const guesses = guessTitle(title, song.channel);
	const quoted = stripNoise(title).match(TITLE_IN);
	if (quoted) guesses.unshift({ track: quoted.slice(2).find(Boolean)!, artist: quoted[1]! });
	// "Song / Artist", as Japanese uploads write it
	const [first, second] = stripNoise(title).split(/\s*[/／]\s*/);
	if (first && second) guesses.push({ track: first, artist: second }, { track: second, artist: first });
	// Those in Latin letters are more often the translation
	const names = song.musicNames ?? [];
	const latin = ({ track }: TitleGuess) => !/(?!\p{Script=Latin})\p{L}/u.test(track);
	guesses.unshift(...names.filter((name) => !latin(name)), ...names.filter(latin));

	const seen = new Set<string>();
	return guesses.flatMap(({ track, artist }) =>
		spellings(track).flatMap((spelling) => {
			const key = `${normalize(spelling)}|${normalize(artist ?? "")}`;
			// A title alone would match songs by anyone
			if (!artist || !normalize(artist) || seen.has(key)) return [];
			seen.add(key);
			return [{ track: spelling, artist }];
		}),
	);
}

/**
 * The name to start with when someone looks for a video's song: the title's own, unless YouTube Music has it in no
 * language, as then the title is a translation. "Bohemian Rhapsody" is ボヘミアン・ラプソディ in Japanese, but itself in others.
 */
export function guessOf(song: SongQuery): Required<TitleGuess> | undefined {
	const own = readingsOf({ ...song, musicNames: undefined });
	const names = (song.musicNames ?? []).flatMap(({ track }) => spellings(stripNoise(track))).map(normalize);
	const known = !names.length || own.some(({ track }) => names.includes(normalize(track)));
	return (known ? own : readingsOf(song))[0];
}

/** Most readings one search asks about. */
const MAX_READINGS = 12;

/** The one search that asks about every reading of a video's title, or null when there is none to ask about. */
export function searchFor(song: SongQuery): string | null {
	const byArtist = new Map<string, string[]>();
	// All are of whoever the song is by, and MusicBrainz may know only one: 아주 NICE is by SEVENTEEN there, not by 세븐틴
	const sameArtist = [...new Set(song.musicNames?.map(({ artist }) => artist))];
	for (const { track, artist } of readingsOf(song).slice(0, MAX_READINGS)) {
		const names = words(sameArtist.includes(artist) ? sameArtist.join(" ") : artist);
		if (names) byArtist.set(names, [...(byArtist.get(names) ?? []), phrase(track)]);
	}
	const asks = [...byArtist].map(([names, tracks]) => `(recording:(${tracks.join(" OR ")}) AND artist:${names})`);
	return asks.length ? asks.join(" OR ") : null;
}

/** All of the words, in any order, for one field of the search; null when there are none. */
function allWords(field: string, text: string) {
	const found = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu);
	return found && `${field}:(${found.map((word) => `+${word}`).join(" ")})`;
}

/** The artists a typed name may mean: this search knows their other names too ("Yonezu" for 米津玄師), which one for songs does not. */
export const artistQuery = (name: string) => {
	const plain = allWords("artist", name);
	return plain && `${plain} OR ${allWords("alias", name)}`;
};

/** Songs by what someone typed: the title, the artist or both. `artistIds` are those the name may mean. Null when there is nothing to look for. */
export function typedQuery(title: string, artist: string, artistIds: string[] = []): string | null {
	const names = [allWords("artist", artist), ...artistIds.map((id) => `arid:${id}`)].filter(Boolean);
	const parts = [allWords("recording", title), names.length ? `(${names.join(" OR ")})` : null].filter(Boolean);
	return parts.length ? parts.join(" AND ") : null;
}

const RECORDING_ID = /^(?:https?:\/\/(?:[\w-]+\.)?musicbrainz\.org\/recording\/)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:[/?#].*)?$/i;

/** The recording id in the address of a song's page on MusicBrainz, or by itself. */
export const recordingIdIn = (text: string) => text.trim().match(RECORDING_ID)?.[1]?.toLowerCase() ?? null;

/** Asks for one recording: a search gives it in the shape that is read here. */
export const recordingQuery = (id: string) => `rid:${id}`;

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

/** The ids of the artists in an answer that fit best. Null when it makes no sense. */
export function readArtistIds(answer: unknown, max = 3): string[] | null {
	const read = z.object({ artists: z.array(z.object({ id: z.string() })) }).safeParse(answer);
	return read.success ? read.data.artists.slice(0, max).map(({ id }) => id) : null;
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

/** 2 when `text` is the artist's name, 1 when it has it as words of its own ("IU" is not in "Genius"), else 0. */
function hasName(text: string, name: string) {
	if (normalize(text) === normalize(name)) return normalize(name) ? 2 : 0;
	const spaced = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
	const word = spaced(name);
	if (!word) return 0;
	// Scripts without spaces between words
	if (!/[\p{Script=Latin}\p{N}]/u.test(word)) return word.length > 1 && spaced(text).includes(word) ? 1 : 0;
	return ` ${spaced(text)} `.includes(` ${word} `) ? 1 : 0;
}

/** Below this a recording is not the song. */
const MIN_SCORE = 5;

/**
 * How well a recording fits a video, or 0 when it is not the song. The title
 * and artist must both agree with one reading of the video's title; the channel
 * may stand for the artist.
 */
export function scoreRecording(recording: Recording, song: SongQuery, readings: Required<TitleGuess>[]): number {
	const names = artistNames(recording);
	const channel = song.channel ? cleanChannel(song.channel) : "";
	const byArtist = (text: string) => 
		Math.max(0, ...[text, ...spellings(text)].flatMap((part) => names.map((name) => hasName(part, name))));
	const fromChannel = channel ? byArtist(channel) : 0;

	const whole = new Set(guessTitle(song.title, song.channel).map(({ track }) => normalize(track)));
	let named = 0;
	const titles = spellings(recording.title);
	// The artist's name is in most titles of their videos, so only a video of just that name is that song
	const fits = (name: string, track: string) => (byArtist(name) === 2 && normalize(name) !== normalize(track) ? 0 : loosely(name, track));
	for (const reading of readings) {
		const title = Math.max(...[recording.title, ...titles].map((name) => fits(name, reading.track)));
		const inTitle = byArtist(reading.artist);
		// "Artist - Song" read the other way round: a video is not named after its artist where its title names more
		// than them, and a piece of the title with their name is not its song either
		if (byArtist(reading.track) === 2 && (!inTitle || !whole.has(normalize(reading.track)))) continue;
		const artist = Math.max(inTitle, fromChannel);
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
		// A music video may tell a story around the song; hours of it are a loop
		else if (off > 240) score -= 2;
		else if (off > 90) score -= 1;
	}
	// "Lemon" is in "Lemonade" too: a part of a title needs the length to agree
	if (named < 5 && (off === null || off > 15)) return 0;
	// Another take of the song than the video, where its own title says so
	const take = `${recording.title} ${recording.disambiguation ?? ""}`;
	if (looksAltered(take) !== looksAltered(song.title)) score -= 1.5;
	if (isTake(recording, song)) score += 1;
	if (recording.releases?.some((release) => release.status === "Official")) score += 0.5;
	return score;
}

/** Whether a recording is the very live take or remix that a video's title names: "水平線 (Live at NISSAN STADIUM, 2026)". Many concerts have a "Song (Live)", so the length must agree. */
function isTake(recording: Recording, song: SongQuery) {
	if (!looksAltered(recording.title) || COVER.test(song.title)) return false;
	if (!song.durationInSec || !recording.length || Math.abs(recording.length / 1000 - song.durationInSec) > 15) return false;
	// YouTube Music calls studio videos live ones too, so its names only count where the video's own title says so
	const names = looksAltered(song.title) ? (song.musicNames ?? []) : [];
	return [...guessTitle(song.title, song.channel), ...names].some(({ track }) => normalize(track) === normalize(recording.title));
}

function dateOf(recording: Recording) {
	// Without a date it goes after every one that has one
	return recording["first-release-date"] || "9999";
}

/** The recording a video is, or null when none fits. Of equal ones, the first released. */
export function pickRecording(recordings: Recording[], song: SongQuery): Recording | null {
	const readings = readingsOf(song);
	let best: { recording: Recording; score: number } | null = null;
	for (const recording of recordings) {
		const score = scoreRecording(recording, song, readings);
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

/** The release a song is best known from: its first official album, else EP, else single. No compilations, and live albums only for a take. */
function homeRelease(recordings: Recording[], take: boolean) {
	const fitting = recordings.flatMap((recording) => recording.releases ?? []).flatMap((release) => {
		const group = release["release-group"];
		const type = TYPE_ORDER.indexOf(group?.["primary-type"] ?? "");
		if (!group || !release.title || type < 0) return [];
		if (release.status !== "Official" || group["secondary-types"]?.some((kind) => !take || !/^(Live|Remix)$/.test(kind))) return [];
		return [{ title: release.title, id: group.id, type, date: release.date || "9999" }];
	});
	return fitting.sort((a, b) => a.type - b.type || a.date.localeCompare(b.date))[0];
}

/** Most other names of an artist that are kept. */
const MAX_NAMES = 4;

/** The other names the first credited artist goes by, one per language before nicknames. `shown` is left out. */
function otherNames(recording: Recording, shown: string): string[] {
	const { artist } = recording["artist-credit"][0]!;
	const seen = new Set([normalize(shown)]);
	return [artist.name, ...(artist.aliases ?? []).filter((alias) => alias.primary).map((alias) => alias.name)]
		.filter((name) => {
			const key = normalize(name);
			if (!key || seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.slice(0, MAX_NAMES);
}

/** The song's recordings among those found: a remaster is one of its own, with its own date and releases. */
function sameSong(recording: Recording, found: Recording[]) {
	const key = (one: Recording) => `${normalize(plainTitle(one.title))}|${one["artist-credit"][0]!.artist.id}`;
	return [recording, ...found.filter((one) => key(one) === key(recording))];
}

/** The year a song first came out. */
function firstYear(recordings: Recording[]) {
	const years = recordings.map((one) => Number(one["first-release-date"]?.slice(0, 4))).filter((year) => year > 0);
	return years.length ? Math.min(...years) : undefined;
}

/** A matched recording as the bot keeps it. `found` is all the search gave. */
export function toSongInfo(recording: Recording, song: SongQuery, found: Recording[] = [], take = isTake(recording, song)): SongInfo {
	const [first] = recording["artist-credit"];
	const artist = creditText(recording);
	const recordings = take ? [recording] : sameSong(recording, found);
	const release = homeRelease(recordings, take);
	const year = firstYear(recordings);
	return {
		recording: recording.id,
		title: recording.title,
		artist,
		mainArtist: first!.name || first!.artist.name,
		artistId: first!.artist.id,
		artistNames: otherNames(recording, artist),
		...(release ? { album: release.title, albumId: release.id } : {}),
		...(year ? { year } : {}),
		...(looksAltered(song.title) ? { altered: true } : {}),
		...(take ? { take } : {}),
	};
}

/** Most songs a search shows. */
const MAX_FOUND = 20;

/**
 * The songs a person can link a video to, from what a search gave, in its order. Many recordings of one song are
 * told apart by nothing one can see: of those only one is there, a `known` one or the closest in length.
 */
export function songsToPick(found: Recording[], song: SongQuery, known: string[] = []): SongInfo[] {
	const groups = new Map<string, Recording[]>();
	for (const recording of found) {
		const key = [recording.title, creditText(recording), recording.disambiguation ?? ""].map(normalize).join("|");
		groups.set(key, [...(groups.get(key) ?? []), recording]);
	}
	const off = ({ length }: Recording) => (length && song.durationInSec ? Math.abs(length / 1000 - song.durationInSec) : Number.POSITIVE_INFINITY);
	const rank = (one: Recording) => (known.includes(one.id) ? -1 : off(one));
	return [...groups.values()].slice(0, MAX_FOUND).map((group) => {
		const best = group.reduce((a, b) => (rank(b) < rank(a) ? b : a));
		return linkedSong(best, song, found);
	});
}

/** A recording that somebody says a video is: it is shown as that, whatever the video's title says. */
export function linkedSong(recording: Recording, song: SongQuery, found: Recording[] = []): SongInfo {
	const info = toSongInfo(recording, song, found, looksAltered(`${recording.title} ${recording.disambiguation ?? ""}`));
	return info.altered ? { ...info, take: true } : info;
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
			const artist = recording["artist-credit"][0]!.artist.name;
			return [{ title, artist, artistNames: otherNames(recording, artist), date: recording["first-release-date"]! }];
		});
}
