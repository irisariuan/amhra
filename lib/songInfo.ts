import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { addedFont, fontsForModel } from "./addedFonts";
import { logger } from "./log/logger";
import { readLogoFont } from "./logoFont";
import { addedId, type TitleFont } from "./logoFontPlan";
import { colourByHand, fontByHand, known, setByHand } from "./looks";
import type { Setting } from "./setting";
import { findAlbum, findLogo, findReleases, movingCoversOn } from "./movingCover";
import type { AlbumCovers, AppleArtist, ArtistLogo, MovingCover } from "./movingCoverPlan";
import { type Refusal, ScheduledFetcher, type ScheduledFetch } from "./scheduledFetch";
import {
	artistQuery,
	linkedSong,
	type NewRelease,
	namesOf,
	newSongsQuery,
	pickRecording,
	readArtistIds,
	readGenres,
	readRecordings,
	type Recording,
	recordingIdIn,
	recordingQuery,
	searchFor,
	type SongInfo,
	type SongQuery,
	songsToPick,
	toNewReleases,
	toSongInfo,
	typedQuery,
} from "./songInfoPlan";
import { isLinked, linkFor, optionsFor } from "./songLinks";
import type { TitleGuess } from "./songTitle";
import { getYouTubeVideoId } from "./youtube";
import { musicNames } from "./youtubeLyrics";

/**
 * Song info from MusicBrainz (https://musicbrainz.org), a free music database:
 * the real title and artist of a YouTube video, its album, year and genres,
 * and what an artist released lately. docs/SONG_INFO.md.
 *
 * MusicBrainz takes one request a second from each address, on average, so
 * nothing here is asked twice: answers are kept in data/songInfo.json, by video,
 * and requests wait in one line (lib/scheduledFetch.ts). What someone is waiting
 * for goes first. Only song and artist names are sent, never who is listening or
 * where.
 */

const log = logger("player");

const API = "https://musicbrainz.org/ws/2";
const COVERS = "https://coverartarchive.org";
// MusicBrainz blocks clients that do not say what they are and where to complain
const USER_AGENT = "Amhra/1.0 (https://github.com/irisariuan/amhra)";
/**
 * One request a second on average is their limit, and above it they refuse
 * everything from the address. So up to ten may go within a second after a quiet
 * time, and from then on one a second; a little over, as their clock is not ours.
 */
const musicBrainz = new ScheduledFetcher(
	{
		averageMs: 1_100,
		burst: 10,
		gapMs: 100,
		timeoutMs: 10_000,
		// It is often busy for some seconds
		tries: 10,
		backoffMs: [5_000, 60_000, 10 * 60_000],
		maxWaiting: 60,
		headers: { "user-agent": USER_AGENT, accept: "application/json" },
		refusal: refusalOf,
	},
	(error) => log.warn("Could not ask MusicBrainz for song info", { error }),
	(response) =>
		log.warn(`MusicBrainz says we ask too fast (zone "${response.headers.get("x-ratelimit-zone")}"): no bursts for ten minutes`),
);

/** Every refusal is a 503: "global" is the whole site being busy and "search" its search, any other zone is about us. */
const BUSY = [null, "", "global", "search"];

function refusalOf(response: Response): Refusal | null {
	if (response.status !== 503) return null;
	return BUSY.includes(response.headers.get("x-ratelimit-zone")) ? "busy" : "too-fast";
}

const DAY_MS = 24 * 60 * 60 * 1000;
const FOUND_TTL = 90 * DAY_MS;
// Someone may add the song
const MISSING_TTL = 7 * DAY_MS;
/** When YouTube did not tell its other names. */
const UNSURE_TTL = 60 * 60 * 1000;
const RELEASES_TTL = DAY_MS;
/** How far back a song still counts as new. */
const NEW_DAYS = 180;
const MAX_SONGS = 5_000;
const MAX_ARTISTS = 1_000;
/** How long a lyrics search waits for the real names before it goes by the title. */
const NAMES_WAIT_MS = 2_500;

/** Goes up when titles or albums are read in a new way, so that songs and what was not found are asked for again. */
const READER = 4;

interface Kept<T> {
	at: number;
	value: T;
	/** Found by an older version: it counts until the song is looked up again. */
	old?: boolean;
}

interface Store {
	/** By video id; null for one that MusicBrainz does not have. */
	songs: Map<string, Kept<SongInfo | null>>;
	/** Genres, by MusicBrainz artist id. */
	genres: Map<string, Kept<string[]>>;
	/** By MusicBrainz artist id. */
	releases: Map<string, Kept<NewRelease[]>>;
	/** Whether an album has a cover, by release group id. */
	covers: Map<string, Kept<boolean>>;
	/** Its covers on Apple Music, or null, by release group id. */
	editions: Map<string, Kept<AlbumCovers | null>>;
	/** Moving covers of what else a song came out on, by recording id. Only asked for when its album has none. */
	releaseCovers: Map<string, Kept<MovingCover[]>>;
	/** By MusicBrainz artist id. */
	logos: Map<string, Kept<KeptLogo>>;
}

interface KeptLogo {
	/** Their page on Apple Music, so that it need not be found again; null when it was not found. */
	apple: AppleArtist | null;
	logo: ArtistLogo | null;
	/** What goes with it, once the model has looked at it; null when it could not tell. */
	font?: TitleFont | null;
}

let file = `${process.cwd()}/data/songInfo.json`;
let store: Store | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

/** Whether MusicBrainz may be asked: MUSICBRAINZ=0 in `.env` turns it off. */
function enabled() {
	return process.env.MUSICBRAINZ !== "0";
}

function load(): Store {
	if (store) return store;
	let saved: Record<string, Record<string, Kept<never>>> = {};
	try {
		if (existsSync(file)) saved = JSON.parse(readFileSync(file, "utf8")) ?? {};
	} catch (error) {
		log.warn("Saved song info unreadable, starting empty", { error });
	}
	const map = (name: string) => new Map(Object.entries(saved[name] ?? {}));
	store = { songs: map("songs"), genres: map("genres"), releases: map("releases"), covers: map("covers"), editions: map("editions"), releaseCovers: map("releaseCovers"), logos: map("logos") };
	if ((saved.reader as unknown) !== READER) {
		for (const [id, kept] of store.songs) {
			if (kept.value) kept.old = true;
			else store.songs.delete(id);
		}
		for (const [id, { value }] of store.editions) if (!value?.moving.length) store.editions.delete(id);
	}
	return store;
}

/** Write now rather than in a few seconds. */
export function flushSongInfo() {
	if (!saveTimer) return;
	clearTimeout(saveTimer);
	saveTimer = null;
	try {
		const all = Object.fromEntries(Object.entries(load()).map(([name, map]) => [name, Object.fromEntries(map)]));
		writeFileSync(`${file}.tmp`, JSON.stringify({ ...all, reader: READER }));
		renameSync(`${file}.tmp`, file);
	} catch (error) {
		log.warn("Could not save song info", { error });
	}
}

function keep<T>(map: Map<string, Kept<T>>, key: string, value: T, max: number, at = Date.now()) {
	// Put back at the end, so the first key is the oldest
	map.delete(key);
	map.set(key, { at, value });
	while (map.size > max) map.delete(map.keys().next().value as string);
	saveSoon();
}

function saveSoon() {
	saveTimer ??= setTimeout(flushSongInfo, 5_000);
	saveTimer.unref?.();
}

function fresh<T>(kept: Kept<T> | undefined, ttl: number): kept is Kept<T> {
	return !!kept && Date.now() - kept.at < ttl;
}

// ---- Asking ----

/** The answer to a request. Null for "not found", or a question it cannot read. Throws on anything else. */
async function ask(fetch: ScheduledFetch, url: string): Promise<unknown> {
	const response = await fetch(url);
	if (response.status === 404 || response.status === 400) return null;
	if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
	return response.json();
}

/** Put a lookup in line, once. Resolves when it is over, however it went: what failed is not kept, so it is asked again another time. */
function queue(key: string, urgent: boolean, run: (fetch: ScheduledFetch) => Promise<void>): Promise<void> {
	return enabled() ? musicBrainz.schedule(key, urgent, run) : Promise.resolve();
}

// ---- Songs ----

/** The automatic match of a video, without asking. Null when it is known to be missing, undefined when it was never asked. */
export function matchedSong(videoId: string): SongInfo | null | undefined {
	const kept = load().songs.get(videoId);
	return fresh(kept, kept?.value ? FOUND_TTL : MISSING_TTL) ? kept!.value : undefined;
}

/**
 * What a video is taken for, without asking: what it was linked to by hand (lib/songLinks.ts), for everyone or for
 * one person, else its automatic match. Null when there is none, undefined when nothing is known yet.
 */
export function knownSong(videoId: string, person?: string | null): SongInfo | null | undefined {
	const auto = matchedSong(videoId);
	if (!isLinked(videoId)) return auto;
	const { song, by } = linkFor(videoId, auto, person);
	// Someone reported a match that was forgotten since: it is looked up again
	return song ?? (by || auto !== undefined ? null : undefined);
}

/** Whether a video is still to be looked up, or once more. */
const toAsk = (videoId: string) => matchedSong(videoId) === undefined || !!load().songs.get(videoId)?.old;

/** An artist's genres, without asking. */
export function knownGenres(artistId: string): string[] {
	return load().genres.get(artistId)?.value ?? [];
}

/** The recordings in an answer. Throws when it is not one, so that it is not taken for "nothing found". */
function recordingsIn(answer: unknown): Recording[] {
	const recordings = answer === null ? [] : readRecordings(answer);
	if (!recordings) throw new Error("MusicBrainz answered in an unknown shape");
	return recordings;
}

async function matchOf(fetch: ScheduledFetch, song: SongQuery): Promise<SongInfo | null> {
	const query = searchFor(song);
	const found = query
		? recordingsIn(await ask(fetch, `${API}/recording?fmt=json&limit=100&query=${encodeURIComponent(query)}`))
		: [];
	const match = pickRecording(found, song);
	return match && toSongInfo(match, song, found);
}

async function lookUp(fetch: ScheduledFetch, song: SongQuery) {
	const { songs } = load();
	const match = await matchOf(fetch, song);
	if (match) return keep(songs, song.id, match, MAX_SONGS);
	// Many labels title their songs in Latin letters or English alone, while MusicBrainz has the original
	const { names, complete } = await musicNames(song.id);
	const byName = names.length ? await matchOf(fetch, { ...song, musicNames: names }) : null;
	keep(songs, song.id, byName, MAX_SONGS, byName || complete ? undefined : Date.now() - MISSING_TTL + UNSURE_TTL);
}

/**
 * Look a video up, unless that was done before. `urgent` when someone is
 * waiting. Resolves when it is known, or could not be found out.
 */
export function learnSong(song: SongQuery, urgent = false): Promise<void> {
	if (!toAsk(song.id)) return Promise.resolve();
	return queue(`song:${song.id}`, urgent, (fetch) => lookUp(fetch, song));
}

/** The rest there is to know of a song already matched: its artist's genres and whether it has a cover. */
export function learnMore(info: SongInfo, urgent = false) {
	const { artistId, albumId } = info;
	if (!fresh(load().genres.get(artistId), FOUND_TTL)) {
		void queue(`genres:${artistId}`, urgent, async (fetch) => {
			const answer = await ask(fetch, `${API}/artist/${artistId}?inc=genres&fmt=json`);
			const genres = answer === null ? [] : readGenres(answer);
			if (!genres) throw new Error("MusicBrainz answered in an unknown shape");
			keep(load().genres, artistId, genres, MAX_ARTISTS);
		});
	}
	if (albumId && urgent && !fresh(load().covers.get(albumId), FOUND_TTL)) {
		void queue(`cover:${albumId}`, urgent, async (fetch) => {
			// It sends on to where the picture is; that it does is all there is to know
			const { status } = await fetch(`${COVERS}/release-group/${albumId}/front-500`, "manual");
			if (status >= 400 && status !== 404) throw new Error(`Cover Art Archive answered ${status}`);
			keep(load().covers, albumId, status !== 404, MAX_SONGS);
		});
	}
}

/** Whether what is known of a video is about what is heard, not about the song it is a cover or a live take of. */
const tellsOf = (info: SongInfo) => !info.altered || !!info.take;

/** After Apple failed to answer, how long to leave it alone. */
const APPLE_BACKOFF_MS = 60_000;
let appleQuietUntil = 0;
/** Albums, artists and songs being looked for. */
const finding = new Set<string>();

/** Look for the covers of a song's album and the artist's logo on Apple Music, unless that was done before. Not in MusicBrainz's line: it is another service. */
async function learnEditions(info: SongInfo) {
	const { albumId, artistId } = info;
	if (!albumId || !tellsOf(info) || !enabled() || !movingCoversOn() || Date.now() < appleQuietUntil) return;
	const { editions, logos } = load();
	const kept = editions.get(albumId);
	const known = logos.get(artistId);
	const wantCovers = !fresh(kept, kept?.value?.moving.length ? FOUND_TTL : MISSING_TTL);
	const wantLogo = !fresh(known, known?.value.logo ? FOUND_TTL : MISSING_TTL) && !finding.has(artistId);
	if ((!wantCovers && !wantLogo) || finding.has(albumId)) return;
	finding.add(albumId);
	if (wantLogo) finding.add(artistId);
	try {
		let apple = known?.value.apple ?? null;
		// The album's page says who the artist is, so it is also read for a song whose covers are known
		if (wantCovers || !apple) {
			const found = await findAlbum(info);
			if (wantCovers || found) keep(editions, albumId, found?.covers ?? null, MAX_SONGS);
			apple ??= found?.artist ?? null;
		}
		// Another album may tell what the last one did not
		if (wantLogo || (apple && known && !known.value.apple)) await learnLogo(artistId, apple);
	} catch (error) {
		appleQuietUntil = Date.now() + APPLE_BACKOFF_MS;
		log.warn("Could not look for covers and logos on Apple Music", { error });
	} finally {
		finding.delete(albumId);
		if (wantLogo) finding.delete(artistId);
	}
}

/** Look for a moving cover on what else a song came out on, unless its album has one or that was done before. */
async function learnReleaseCovers(info: SongInfo) {
	const { albumId, recording } = info;
	if (!tellsOf(info) || !enabled() || !movingCoversOn() || Date.now() < appleQuietUntil) return;
	const { editions, releaseCovers } = load();
	const album = albumId ? editions.get(albumId) : null;
	// Not while its album is still to be asked about
	if (album === undefined || album?.value?.moving.length || finding.has(recording)) return;
	const kept = releaseCovers.get(recording);
	if (fresh(kept, kept?.value.length ? FOUND_TTL : MISSING_TTL)) return;
	finding.add(recording);
	try {
		keep(releaseCovers, recording, await findReleases(info), MAX_SONGS);
	} catch (error) {
		appleQuietUntil = Date.now() + APPLE_BACKOFF_MS;
		log.warn("Could not look for a song's covers on Apple Music", { error });
	} finally {
		finding.delete(recording);
	}
}

/** Look for the logo on an artist's page. */
async function learnLogo(artistId: string, apple: AppleArtist | null) {
	const { logos } = load();
	const before = logos.get(artistId)?.value;
	// Should the page fail, it alone is asked for again
	if (apple) logos.set(artistId, { at: 0, value: { ...before, apple, logo: before?.logo ?? null } });
	const logo = apple && (await findLogo(apple));
	const same = logo && before?.logo?.path === logo.path;
	keep(logos, artistId, { apple, logo, ...(same && before?.font ? { font: before.font } : {}) }, MAX_ARTISTS);
}

/**
 * Have the model choose the font that goes with a song's artist, unless it did: it is remembered for the artist.
 * Only for what somebody sees, as it is work: a logo is shown over a moving cover alone.
 */
export async function learnFont(url: string | undefined, setting?: Setting, person?: string) {
	const shown = shownSongInfo(url, person);
	const info = knownSong((url && getYouTubeVideoId(url)) || "", person);
	if (!info || !shown?.movingCover || !shown.artistLogo) return;
	const { artistId, mainArtist } = info;
	const { logos } = load();
	const { logo, font: chosen } = logos.get(artistId)?.value ?? {};
	if (!logo || chosen !== undefined || fontByHand(artistId)) return;
	const font = await readLogoFont(logo, { name: mainArtist, genres: shown.genres }, setting, fontsForModel());
	// It may be another one by now
	const kept = logos.get(artistId);
	if (font === undefined || kept?.value.logo?.path !== logo.path) return;
	kept.value = { ...kept.value, font };
	saveSoon();
}

/** Have the model choose anew, when the artist is shown next: for one artist, all, or those that have a font of this family. */
export function chooseAgain(which: { artistId: string } | { family: string } | "all") {
	const { logos } = load();
	const forget = ({ value }: Kept<KeptLogo>) => delete value.font;
	if (which === "all") for (const kept of logos.values()) forget(kept);
	else if ("family" in which) {
		for (const kept of logos.values()) if (kept.value.font?.family === which.family) forget(kept);
	} else {
		const kept = logos.get(which.artistId);
		if (kept) forget(kept);
	}
	saveSoon();
}

/** The font the model chose for an artist: undefined while it did not, null when there is none to be had. */
export const chosenFont = (artistId: string): TitleFont | null | undefined => load().logos.get(artistId)?.value.font;

/** A font with what a page has to know of it to get it, if an admin added it. */
export interface ShownFont extends TitleFont {
	added?: { id: string; version: string; weights: number[]; variable: boolean; italic: boolean; hand: boolean };
}

function shownFont(font: TitleFont | null | undefined): ShownFont | null {
	const there = known(font);
	const id = there && addedId(there.family);
	const own = id && addedFont(id);
	if (!there || !id || !own) return there;
	const { version, weights, variable, italic, category } = own;
	return { ...there, added: { id, version, weights, variable, italic, hand: category === "handwriting" } };
}

/** Look up a song that is shown, and all there is to show of it: the one that plays now, or with `urgent` off the one after it. */
export async function learnPlaying(song: SongQuery, urgent = true) {
	await learnSong(song, urgent);
	await learnShown(song.id);
}

/**
 * All there is to show of the song that a video is taken for, by everyone or by one person, unless it was looked up
 * before. Asked at each look at a player, as what the video is linked to may change while it plays.
 */
async function learnShown(videoId: string, person?: string) {
	const info = knownSong(videoId, person);
	if (!info) return;
	learnMore(info, true);
	await learnEditions(info);
	await learnReleaseCovers(info);
}

/** What a watched player shows of the song that plays: its covers, genres and logo, and the font that goes with it. */
export function learnWatched(url: string | undefined, person?: string) {
	const id = url && getYouTubeVideoId(url);
	if (!id) return;
	void learnShown(id, person);
	void learnFont(url, undefined, person);
}

// ---- Linking by hand ----

/** How long what a search gave is used again. */
const SEARCH_TTL = 10 * 60_000;
const MAX_SEARCHES = 100;
const searches = new Map<string, { at: number; found: Promise<Recording[] | null> }>();

/** Whether there is a database to search. */
export const canSearchSongs = enabled;

/** Ask for songs, once for the same. Null when it did not answer. */
function search(key: string, run: (fetch: ScheduledFetch) => Promise<Recording[]>): Promise<Recording[] | null> {
	const kept = searches.get(key);
	if (kept && Date.now() - kept.at < SEARCH_TTL) return kept.found;
	let found: Recording[] | null = null;
	const answer = queue(`search:${key}`, true, async (fetch) => {
		found = await run(fetch);
	}).then(() => {
		if (!found) searches.delete(key);
		return found;
	});
	searches.set(key, { at: Date.now(), found: answer });
	while (searches.size > MAX_SEARCHES) searches.delete(searches.keys().next().value as string);
	return answer;
}

const searchFrom = (fetch: ScheduledFetch, kind: "recording" | "artist", query: string, limit: number) =>
	ask(fetch, `${API}/${kind}?fmt=json&limit=${limit}&query=${encodeURIComponent(query)}`);

const oneRecording = (id: string) => search(id, async (fetch) => recordingsIn(await searchFrom(fetch, "recording", recordingQuery(id), 1)));

/** The songs in the database by a typed title, artist or both, or by the address of its page there. Null when it did not answer. */
export async function findSongs(video: SongQuery, title: string, artist: string): Promise<SongInfo[] | null> {
	const id = recordingIdIn(title);
	const found = await (id
		? oneRecording(id)
		: search(JSON.stringify([title, artist].map((text) => text.trim().toLowerCase())), async (fetch) => {
				const byName = artistQuery(artist);
				const artists = byName ? readArtistIds((await searchFrom(fetch, "artist", byName, 3)) ?? { artists: [] }) : [];
				if (!artists) throw new Error("MusicBrainz answered in an unknown shape");
				const query = typedQuery(title, artist, artists);
				return query ? recordingsIn(await searchFrom(fetch, "recording", query, 100)) : [];
			}));
	if (!found) return null;
	const songs = songsToPick(found, video, optionsFor(video.id, matchedSong(video.id)).map(({ song }) => song.recording));
	for (const song of songs) offered.set(`${video.id}:${song.recording}`, song);
	while (offered.size > MAX_OFFERED) offered.delete(offered.keys().next().value as string);
	return songs;
}

/** Songs that searches showed for a video, for the pick to be what was seen. */
const offered = new Map<string, SongInfo>();
const MAX_OFFERED = 2_000;

/** The song somebody picked for a video. Null when there is none by that id, undefined when the database did not answer. */
export async function songToLink(video: SongQuery, recording: string): Promise<SongInfo | null | undefined> {
	const known = optionsFor(video.id, matchedSong(video.id)).find(({ song }) => song.recording === recording)?.song ?? offered.get(`${video.id}:${recording}`);
	if (known) return tellsOf(known) ? known : { ...known, take: true };
	const found = await oneRecording(recording);
	return found && (found[0] ? linkedSong(found[0], video, found) : null);
}

/** What a person sees of a song that they linked or reported themselves. Undefined when that is what everyone sees. */
export function ownSongInfo(url: string | undefined, person: string): ShownSongInfo | null | undefined {
	const id = url ? getYouTubeVideoId(url) : null;
	if (!id || !isLinked(id)) return undefined;
	const [own, others] = [knownSong(id, person), knownSong(id)];
	if (own?.recording === others?.recording) return undefined;
	learnWatched(url, person);
	return shownSongInfo(url, person);
}

/** The names {@link namesFor} gives, if they are known already; undefined when the song was never looked up. */
export function knownNames(url: string): TitleGuess[] | undefined {
	const id = getYouTubeVideoId(url);
	const info = id ? knownSong(id) : null;
	return info === undefined ? undefined : info ? namesOf(info) : [];
}

/** Goes behind a video's address where it was linked by hand, to tell what was found by the names it had before. */
export function linkedName(url: string) {
	const id = getYouTubeVideoId(url);
	return id && isLinked(id) ? `#${knownSong(id)?.recording ?? "none"}` : "";
}

/**
 * The real song and artist names of a track, best first, for looking it up
 * elsewhere. Empty when it has no match or the answer takes too long; never
 * throws.
 */
export async function namesFor(track: {
	url: string;
	title: string;
	channel?: string;
	durationInSec?: number;
}): Promise<TitleGuess[]> {
	const id = getYouTubeVideoId(track.url);
	if (!id) return [];
	if (toAsk(id) && !(isLinked(id) && knownSong(id))) {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, NAMES_WAIT_MS);
		});
		const { title, channel, durationInSec } = track;
		await Promise.race([learnSong({ id, title, channel, durationInSec }, true), late]);
		clearTimeout(timer);
	}
	return knownNames(track.url) ?? [];
}

/** What the dashboard shows of the playing song (its SongInfo type). */
export interface ShownSongInfo {
	title: string;
	artist: string;
	album: string | null;
	year: number | null;
	genres: string[];
	/** Release group id of its cover, when it has one. */
	coverId: string | null;
	/** Its album's moving cover, else that of its single or another release, when there is one. */
	movingCover: MovingCover | null;
	/** Those of the other editions that look different. */
	otherMovingCovers: MovingCover[];
	/** Its other editions' normal covers: paths of pictures on Apple's is1-ssl.mzstatic.com, without their size. */
	otherCovers: string[];
	/**
	 * The artist's name as they draw it: a picture on Apple's is1-ssl.mzstatic.com, without its size, and
	 * the font for the song's title that goes with it, once the model chose one. Null for a song by several.
	 */
	artistLogo: (ArtistLogo & { font: ShownFont | null }) | null;
	/** The font for the song's title: that of the logo, or the one an admin set, which an artist without a logo can have too. */
	titleFont: (ShownFont & { byHand: boolean }) | null;
	/** The player's colour, "#rrggbb", where an admin set one for the album. */
	colour: string | null;
	/** Its page on MusicBrainz. */
	url: string;
}

/** Whether a song is by its main artist alone, guests aside: the logo of one would leave out the other. */
function byOne({ artist, mainArtist }: SongInfo) {
	const rest = artist.startsWith(mainArtist) ? artist.slice(mainArtist.length) : null;
	return rest !== null && /^$|^\s*[(,]?\s*(feat|ft|featuring)\b/i.test(rest);
}

/**
 * What to show of a video, from what is known. Null for a cover, live take or
 * remix that is not known itself: the names would be the original's, not what is heard.
 */
export function shownSongInfo(url: string | undefined, person?: string): ShownSongInfo | null {
	const id = url && getYouTubeVideoId(url);
	const info = id ? knownSong(id, person) : null;
	if (!info || !tellsOf(info)) return null;
	const editions = movingCoversOn() && info.albumId ? load().editions.get(info.albumId)?.value : null;
	const moving = editions?.moving.length ? editions.moving : ((movingCoversOn() && load().releaseCovers.get(info.recording)?.value) || []);
	const logo = movingCoversOn() && byOne(info) ? load().logos.get(info.artistId)?.value : null;
	const byHand = fontByHand(info.artistId);
	const font = shownFont(byHand ?? (logo?.logo ? logo.font : null));
	return {
		title: info.title,
		artist: info.artist,
		album: info.album ?? null,
		year: info.year ?? null,
		genres: knownGenres(info.artistId).slice(0, 3),
		coverId: info.albumId && load().covers.get(info.albumId)?.value ? info.albumId : null,
		movingCover: moving[0] ?? null,
		otherMovingCovers: moving.slice(1),
		// The first is the standard edition's, which the Cover Art Archive has too
		otherCovers: editions?.still.slice(1) ?? [],
		artistLogo: logo?.logo ? { ...logo.logo, font } : null,
		titleFont: font && { ...font, byHand: !!byHand },
		colour: colourByHand(info.albumId),
		url: `https://musicbrainz.org/recording/${info.recording}`,
	};
}

// ---- For the editor of looks ----

/** The songs with a sure match, newest first, by whom they are. */
function* matchedSongs() {
	for (const [videoId] of [...load().songs].reverse()) {
		const info = knownSong(videoId);
		if (info && tellsOf(info)) yield { videoId, info };
	}
}

export interface KnownArtist {
	id: string;
	name: string;
	/** The font or the colour of an album is set by hand. */
	byHand: boolean;
}

/**
 * Artists whose looks can be set: those of songs looked up so far, found by their name or that of an album or
 * song of theirs. First those with something set by hand, then those looked up last.
 */
export function findArtists(text: string, max = 30): KnownArtist[] {
	const words = text.normalize("NFKC").toLowerCase().split(/\s+/).filter(Boolean);
	const { artists: withFont, albums: withColour } = setByHand();
	const found = new Map<string, KnownArtist>();
	const has = (...names: (string | undefined)[]) => {
		const all = names.join("\n").normalize("NFKC").toLowerCase();
		return words.every((word) => all.includes(word));
	};
	const coloured = new Set<string>();
	for (const { info } of matchedSongs()) {
		const { artistId: id, mainArtist: name, artistNames, album, albumId, title } = info;
		if (albumId && withColour.has(albumId)) coloured.add(id);
		if (!found.has(id) && has(name, ...artistNames, album, title)) found.set(id, { id, name, byHand: false });
	}
	// Whose songs were forgotten since
	for (const [id, name] of withFont) if (!found.has(id) && name && has(name)) found.set(id, { id, name, byHand: true });
	const all = [...found.values()].map((artist) => ({ ...artist, byHand: withFont.has(artist.id) || coloured.has(artist.id) }));
	return [...all.filter(({ byHand }) => byHand), ...all.filter(({ byHand }) => !byHand)].slice(0, max);
}

/** One artist, with a song of each album that is known, newest first. Null for one that is not. */
export function artistToEdit(id: string, max = 60) {
	const albums = new Map<string, { id: string | null; videoId: string; song: ShownSongInfo }>();
	let name = setByHand().artists.get(id);
	for (const { videoId, info } of matchedSongs()) {
		if (info.artistId !== id) continue;
		name = info.mainArtist;
		const song = albums.size < max && !albums.has(info.albumId ?? "") && shownSongInfo(`https://www.youtube.com/watch?v=${videoId}`);
		if (song) albums.set(info.albumId ?? "", { id: info.albumId ?? null, videoId, song });
	}
	if (!name) return null;
	return { id, name, fontByHand: fontByHand(id), /** Null too while the model has not chosen. */ fontChosen: chosenFont(id) ?? null, albums: [...albums.values()] };
}

// ---- New releases ----

/**
 * What an artist released in the last half year, newest first, from what is
 * known; undefined when it was never asked. An answer older than a day is still
 * given, while a new one is fetched for the next time.
 */
export function newReleases(artistId: string, now = Date.now()): NewRelease[] | undefined {
	const kept = load().releases.get(artistId);
	if (!fresh(kept, RELEASES_TTL)) {
		void queue(`releases:${artistId}`, false, async (fetch) => {
			const day = (at: number) => new Date(at).toISOString().slice(0, 10);
			const query = newSongsQuery(artistId, day(now - NEW_DAYS * DAY_MS), day(now));
			const recordings = recordingsIn(
				await ask(fetch, `${API}/recording?fmt=json&limit=50&query=${encodeURIComponent(query)}`),
			);
			keep(load().releases, artistId, toNewReleases(recordings, artistId), MAX_ARTISTS);
		});
	}
	return kept?.value;
}

/** Read and write another file, and forget what was loaded and queued. For tests. */
export function useSongInfoFile(path: string) {
	if (saveTimer) clearTimeout(saveTimer);
	saveTimer = null;
	file = path;
	store = null;
	musicBrainz.reset();
	appleQuietUntil = 0;
	searches.clear();
	offered.clear();
}

process.once("exit", flushSongInfo);
