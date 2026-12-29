import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { logger } from "./log/logger";
import { findMovingCover, movingCoversOn } from "./movingCover";
import type { MovingCover } from "./movingCoverPlan";
import {
	type NewRelease,
	namesOf,
	newSongsQuery,
	pickRecording,
	readGenres,
	readRecordings,
	type Recording,
	searchFor,
	type SongInfo,
	type SongQuery,
	toNewReleases,
	toSongInfo,
} from "./songInfoPlan";
import type { TitleGuess } from "./songTitle";
import { getYouTubeVideoId } from "./youtube";

/**
 * Song info from MusicBrainz (https://musicbrainz.org), a free music database:
 * the real title and artist of a YouTube video, its album, year and genres,
 * and what an artist released lately. docs/SONG_INFO.md.
 *
 * MusicBrainz takes one request a second from each address, so nothing here is
 * asked twice: answers are kept in data/songInfo.json, by video, and requests
 * wait in one line. What someone is waiting for goes first. Only song and
 * artist names are sent, never who is listening or where.
 */

const log = logger("player");

const API = "https://musicbrainz.org/ws/2";
const COVERS = "https://coverartarchive.org";
// MusicBrainz blocks clients that do not say what they are and where to complain
const USER_AGENT = "Amhra/1.0 (https://github.com/irisariuan/amhra)";
/** One a second is the limit; a little over, as their clock is not ours. */
const SPACING_MS = 1_100;
const TIMEOUT_MS = 10_000;
/**
 * MusicBrainz often answers 503 for being busy with everyone, and the same
 * request goes through a moment later: this many in all, a little further apart
 * each time.
 */
const BUSY_TRIES = 6;
/** After a failed request, how long to leave the service alone: longer each time in a row. */
const BACKOFF_MS = [5_000, 60_000, 10 * 60_000];

const DAY_MS = 24 * 60 * 60 * 1000;
const FOUND_TTL = 90 * DAY_MS;
// Someone may add the song
const MISSING_TTL = 7 * DAY_MS;
const RELEASES_TTL = DAY_MS;
/** How far back a song still counts as new. */
const NEW_DAYS = 180;
const MAX_SONGS = 5_000;
const MAX_ARTISTS = 1_000;
/** Most lookups that wait in line with nobody waiting for them; the oldest go first. */
const MAX_WAITING = 60;
/** How long a lyrics search waits for the real names before it goes by the title. */
const NAMES_WAIT_MS = 2_500;

interface Kept<T> {
	at: number;
	value: T;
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
	/** Its moving cover on Apple Music, or null, by release group id. */
	moving: Map<string, Kept<MovingCover | null>>;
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
	store = { songs: map("songs"), genres: map("genres"), releases: map("releases"), covers: map("covers"), moving: map("moving") };
	return store;
}

/** Write now rather than in a few seconds. */
export function flushSongInfo() {
	if (!saveTimer) return;
	clearTimeout(saveTimer);
	saveTimer = null;
	try {
		const all = Object.fromEntries(Object.entries(load()).map(([name, map]) => [name, Object.fromEntries(map)]));
		writeFileSync(`${file}.tmp`, JSON.stringify(all));
		renameSync(`${file}.tmp`, file);
	} catch (error) {
		log.warn("Could not save song info", { error });
	}
}

function keep<T>(map: Map<string, Kept<T>>, key: string, value: T, max: number) {
	// Put back at the end, so the first key is the oldest
	map.delete(key);
	map.set(key, { at: Date.now(), value });
	while (map.size > max) map.delete(map.keys().next().value as string);
	saveTimer ??= setTimeout(flushSongInfo, 5_000);
	saveTimer.unref?.();
}

function fresh<T>(kept: Kept<T> | undefined, ttl: number): kept is Kept<T> {
	return !!kept && Date.now() - kept.at < ttl;
}

// ---- One request a second ----

interface Job {
	key: string;
	urgent: boolean;
	run(): Promise<void>;
	done: Promise<void>;
	finish(): void;
}

let line: Job[] = [];
const running = new Map<string, Job>();
let working = false;
let nextAt = 0;
let failures = 0;
let quietUntil = 0;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One request, in its turn. Null for "not found", or a question it cannot read. Throws on anything else. */
async function ask(url: string): Promise<unknown> {
	const response = await request(url);
	if (response.status === 404 || response.status === 400) return null;
	if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
	return response.json();
}

/** The same, for the answer itself. Asked again while the service is busy. */
async function request(url: string, redirect: RequestRedirect = "follow"): Promise<Response> {
	for (let tries = 1; ; tries++) {
		const wait = nextAt - Date.now();
		if (wait > 0) await sleep(wait);
		nextAt = Date.now() + SPACING_MS;
		const response = await fetch(url, {
			redirect,
			headers: { "user-agent": USER_AGENT, accept: "application/json" },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (response.status !== 503 || tries >= BUSY_TRIES) return response;
		await response.body?.cancel();
		nextAt += (tries - 1) * 500;
	}
}

async function work() {
	if (working) return;
	working = true;
	try {
		while (line.length) {
			const urgent = line.findIndex((job) => job.urgent);
			const [job] = line.splice(Math.max(0, urgent), 1);
			running.set(job!.key, job!);
			try {
				await job!.run();
				failures = 0;
			} catch (error) {
				// Not kept, so it is asked again another time
				quietUntil = Date.now() + BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)]!;
				failures++;
				log.warn("Could not ask MusicBrainz for song info", { error });
				for (const left of line.splice(0)) left.finish();
			} finally {
				running.delete(job!.key);
				job!.finish();
			}
		}
	} finally {
		working = false;
	}
}

/** Put a lookup in line, once. Resolves when it is over, however it went. */
function queue(key: string, urgent: boolean, run: () => Promise<void>): Promise<void> {
	if (!enabled() || Date.now() < quietUntil) return Promise.resolve();
	const waiting = running.get(key) ?? line.find((job) => job.key === key);
	if (waiting) {
		waiting.urgent ||= urgent;
		return waiting.done;
	}
	let finish = () => {};
	const done = new Promise<void>((resolve) => {
		finish = resolve;
	});
	line.push({ key, urgent, run, done, finish });
	const idle = line.filter((job) => !job.urgent);
	if (idle.length > MAX_WAITING) {
		line = line.filter((job) => job !== idle[0]);
		idle[0]!.finish();
	}
	void work();
	return done;
}

// ---- Songs ----

/** What is known of a video, without asking. Null when it is known to be missing, undefined when it was never asked. */
export function knownSong(videoId: string): SongInfo | null | undefined {
	const kept = load().songs.get(videoId);
	return fresh(kept, kept?.value ? FOUND_TTL : MISSING_TTL) ? kept!.value : undefined;
}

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

async function lookUp(song: SongQuery) {
	const query = searchFor(song);
	const found = query
		? recordingsIn(await ask(`${API}/recording?fmt=json&limit=100&query=${encodeURIComponent(query)}`))
		: [];
	const match = pickRecording(found, song);
	keep(load().songs, song.id, match && toSongInfo(match, song, found), MAX_SONGS);
}

/**
 * Look a video up, unless that was done before. `urgent` when someone is
 * waiting. Resolves when it is known, or could not be found out.
 */
export function learnSong(song: SongQuery, urgent = false): Promise<void> {
	if (knownSong(song.id) !== undefined) return Promise.resolve();
	return queue(`song:${song.id}`, urgent, () => lookUp(song));
}

/** The rest there is to know of a song already matched: its artist's genres and whether it has a cover. */
export function learnMore(info: SongInfo, urgent = false) {
	const { artistId, albumId } = info;
	if (!fresh(load().genres.get(artistId), FOUND_TTL)) {
		void queue(`genres:${artistId}`, urgent, async () => {
			const answer = await ask(`${API}/artist/${artistId}?inc=genres&fmt=json`);
			const genres = answer === null ? [] : readGenres(answer);
			if (!genres) throw new Error("MusicBrainz answered in an unknown shape");
			keep(load().genres, artistId, genres, MAX_ARTISTS);
		});
	}
	if (albumId && urgent && !fresh(load().covers.get(albumId), FOUND_TTL)) {
		void queue(`cover:${albumId}`, urgent, async () => {
			// It sends on to where the picture is; that it does is all there is to know
			const { status } = await request(`${COVERS}/release-group/${albumId}/front-500`, "manual");
			if (status >= 400 && status !== 404) throw new Error(`Cover Art Archive answered ${status}`);
			keep(load().covers, albumId, status !== 404, MAX_SONGS);
		});
	}
}

/** After Apple failed to answer, how long to leave it alone. */
const APPLE_BACKOFF_MS = 60_000;
let appleQuietUntil = 0;
const findingCovers = new Set<string>();

/** Look for the moving cover of a song's album, unless that was done before. Not in MusicBrainz's line: it is another service. */
async function learnMovingCover(info: SongInfo) {
	const { albumId } = info;
	if (!albumId || info.altered || !enabled() || !movingCoversOn() || Date.now() < appleQuietUntil) return;
	const kept = load().moving.get(albumId);
	if (fresh(kept, kept?.value ? FOUND_TTL : MISSING_TTL) || findingCovers.has(albumId)) return;
	findingCovers.add(albumId);
	try {
		keep(load().moving, albumId, await findMovingCover(info), MAX_SONGS);
	} catch (error) {
		appleQuietUntil = Date.now() + APPLE_BACKOFF_MS;
		log.warn("Could not look for a moving cover on Apple Music", { error });
	} finally {
		findingCovers.delete(albumId);
	}
}

/** Look up a song that is shown, and all there is to show of it: the one that plays now, or with `urgent` off the one after it. */
export async function learnPlaying(song: SongQuery, urgent = true) {
	await learnSong(song, urgent);
	const info = knownSong(song.id);
	if (!info) return;
	learnMore(info, true);
	await learnMovingCover(info);
}

/** The names {@link namesFor} gives, if they are known already; undefined when the song was never looked up. */
export function knownNames(url: string): TitleGuess[] | undefined {
	const id = getYouTubeVideoId(url);
	const info = id ? knownSong(id) : null;
	return info === undefined ? undefined : info ? namesOf(info) : [];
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
	if (knownSong(id) === undefined) {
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
	/** Its album's moving cover, when there is one. */
	movingCover: MovingCover | null;
	/** Its page on MusicBrainz. */
	url: string;
}

/**
 * What to show of a video, from what is known. Null for a cover, live take or
 * remix: the names would be the original's, not what is heard.
 */
export function shownSongInfo(url: string | undefined): ShownSongInfo | null {
	const id = url && getYouTubeVideoId(url);
	const info = id ? knownSong(id) : null;
	if (!info || info.altered) return null;
	return {
		title: info.title,
		artist: info.artist,
		album: info.album ?? null,
		year: info.year ?? null,
		genres: knownGenres(info.artistId).slice(0, 3),
		coverId: info.albumId && load().covers.get(info.albumId)?.value ? info.albumId : null,
		movingCover: (movingCoversOn() && info.albumId && load().moving.get(info.albumId)?.value) || null,
		url: `https://musicbrainz.org/recording/${info.recording}`,
	};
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
		void queue(`releases:${artistId}`, false, async () => {
			const day = (at: number) => new Date(at).toISOString().slice(0, 10);
			const query = newSongsQuery(artistId, day(now - NEW_DAYS * DAY_MS), day(now));
			const recordings = recordingsIn(
				await ask(`${API}/recording?fmt=json&limit=50&query=${encodeURIComponent(query)}`),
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
	for (const job of line.splice(0)) job.finish();
	nextAt = quietUntil = appleQuietUntil = failures = 0;
}

process.once("exit", flushSongInfo);
