/**
 * How radio mode chooses what to play next, from what has been listened to.
 *
 * Pure: no YouTube, no Discord, no files. lib/voice/suggest.ts feeds it the
 * listen history and search results, so every rule here can be tested.
 *
 * In short:
 *  1. Every track in the history gets a score: played more, played lately and
 *     played to the end all count up; skipped early counts down.
 *  2. The best few become seeds, at most one per artist so a seed list is not
 *     five songs by the same band. The song playing now is always one.
 *  3. Each seed is searched for, and so are the newest songs of the artists
 *     the listeners like most. A result found from several seeds, by a liked
 *     artist, or released in the last few months ranks higher; one heard
 *     before, even long ago, ranks lower, so the radio keeps finding songs the
 *     room has not heard. Anything heard lately, too long or too short to be
 *     a song, or the same song uploaded again, is dropped.
 *
 * Where MusicBrainz knows a video, the artist is the real one rather than the
 * channel, the same song under another title is still the same song, and
 * genres the listeners like count. Where it does not, the title and channel
 * have to do.
 */

import { looksLikeCover, type NewRelease, type SongInfo, workKey } from "../songInfoPlan";
import { normalize } from "../songTitle";

/** What MusicBrainz knows of a video (lib/songInfo.ts), once it was looked up. */
export interface SongFacts {
	info: SongInfo;
	/** The artist's genres. */
	genres: string[];
}

/** One track heard in a guild, or by a member. */
export interface ListenEvent {
	/** YouTube video id. */
	id: string;
	title: string;
	/** Channel name, which on YouTube is usually the artist. */
	channel: string;
	/** Epoch ms when it started. */
	at: number;
	/** Skipped before it was halfway through. */
	skipped?: boolean;
	/** Picked by the radio rather than by a person. */
	radio?: boolean;
	/** Looked up as the radio reads the history; not saved with it. */
	facts?: SongFacts;
}

/** A track to search from, and why. */
export interface Seed {
	id: string;
	title: string;
	channel: string;
	score: number;
	facts?: SongFacts;
	/** A new song this seed is to find, and nothing else. */
	release?: NewRelease;
}

/** A search result the radio may pick. */
export interface Candidate {
	id: string;
	url: string;
	title: string;
	channel: string;
	durationInSec: number;
	/** Days since it was uploaded, when the search said. */
	ageDays?: number;
	facts?: SongFacts;
}

export interface RankedCandidate extends Candidate {
	score: number;
	/** Why, in words: "Because you played …" or "New from …". */
	because: string;
	/** The seed the reason names: its video id, or "new:" and an `artistKey` for a new-release search. */
	seedId: string;
}

/** Said instead of a reason that would name a song or artist from another server. */
export const PRIVATE_REASON = "Based on your listening";

/**
 * The reason to show in a guild. A seed can come from a listener's plays in
 * another server, so a reason only names its song or artist when this guild
 * played it too (or it is playing now); otherwise it says PRIVATE_REASON.
 * `ids` are video ids and `artists` are artistKey()s known in this guild.
 */
export function localReason(
	track: Pick<RankedCandidate, "because" | "seedId">,
	local: { ids: Set<string>; artists: Set<string> },
): string {
	const known = track.seedId.startsWith("new:")
		? local.artists.has(track.seedId.slice("new:".length))
		: local.ids.has(track.seedId);
	return known ? track.because : PRIVATE_REASON;
}

/** A listen this old counts half as much as one today. */
export const HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
/** Songs this recent in the history are not played again. */
export const RECENT_WINDOW = 40;
/** Shorter than this is a jingle or a clip, not a song. */
export const MIN_SONG_SEC = 60;
/** Longer than this is a mix, an album or a livestream. */
export const MAX_SONG_SEC = 12 * 60;
/** Uploaded within this many days counts as a new song. */
export const NEW_SONG_DAYS = 180;
/** How many liked artists get a search for their newest songs. */
export const DISCOVERY_ARTISTS = 2;

/** How much one listen is worth, by how old it is and how it went. */
export function listenWeight(event: ListenEvent, now: number): number {
	const age = Math.max(0, now - event.at);
	const decay = 0.5 ** (age / HALF_LIFE_MS);
	if (event.skipped) return -1.5 * decay;
	// The radio's own picks count less, or it would only ever agree with itself
	return (event.radio ? 0.5 : 1) * decay;
}

/** Each track's total score across the history, best first. */
export function scoreTracks(events: ListenEvent[], now: number): Seed[] {
	const byId = new Map<string, Seed>();
	for (const event of events) {
		const seed = byId.get(event.id) ?? {
			id: event.id,
			title: event.title,
			channel: event.channel,
			score: 0,
			...(event.facts ? { facts: event.facts } : {}),
		};
		seed.score += listenWeight(event, now);
		byId.set(event.id, seed);
	}
	return [...byId.values()].sort((a, b) => b.score - a.score);
}

/**
 * Who a track is by: the artist MusicBrainz names, or else the channel. A
 * cover's singer is not the artist it names, so there it is the channel too.
 */
export function artistKey(track: { channel: string; facts?: SongFacts }): string {
	const info = track.facts?.info;
	return info && !info.altered ? `mb:${info.artistId}` : channelKey(track.channel);
}

/** What to call whoever {@link artistKey} names. */
export function artistName(track: { channel: string; facts?: SongFacts }): string {
	const info = track.facts?.info;
	return info && !info.altered ? info.mainArtist : track.channel;
}

/**
 * How much the listeners like each artist: positive likes, negative skips. By
 * {@link artistKey}, and by channel under "channel:" for candidates whose
 * artist is not known yet.
 */
export function channelAffinity(
	events: ListenEvent[],
	now: number,
): Map<string, number> {
	const affinity = new Map<string, number>();
	for (const event of events) {
		const weight = listenWeight(event, now);
		const channel = channelKey(event.channel);
		for (const key of [artistKey(event), channel && `channel:${channel}`]) {
			if (key) affinity.set(key, (affinity.get(key) ?? 0) + weight);
		}
	}
	return affinity;
}

/** How much the listeners like whoever a candidate is by. */
function likedArtist(affinity: Map<string, number>, video: Candidate): number {
	const key = artistKey(video);
	const channel = channelKey(video.channel);
	if (!key.startsWith("mb:")) return affinity.get(`channel:${channel}`) ?? affinity.get(key) ?? 0;
	// And listens on that channel whose artist is not known yet
	return (affinity.get(key) ?? 0) + (affinity.get(channel) ?? 0);
}

/** How much of what the listeners like is each genre, 0 to 1; mostly skipped ones are below 0. */
export function genreTaste(events: ListenEvent[], now: number): Map<string, number> {
	const taste = new Map<string, number>();
	let total = 0;
	for (const event of events) {
		if (!event.facts?.genres.length) continue;
		const weight = listenWeight(event, now);
		total += Math.abs(weight);
		for (const genre of event.facts.genres) taste.set(genre, (taste.get(genre) ?? 0) + weight);
	}
	for (const [genre, weight] of taste) taste.set(genre, weight / total);
	return taste;
}

/** A bonus for genres the listeners like: the average of the two they like most in it. */
export function genreBonus(taste: Map<string, number> | undefined, genres: string[] | undefined): number {
	if (!taste?.size || !genres?.length) return 0;
	const best = genres
		.map((genre) => taste.get(genre) ?? 0)
		.sort((a, b) => b - a)
		.slice(0, 2);
	return 0.6 * (best.reduce((sum, share) => sum + share, 0) / best.length);
}

/**
 * The tracks to search from: the one playing now, then the best scored, one
 * per artist, up to `count`.
 */
export function pickSeeds(
	events: ListenEvent[],
	now: number,
	count: number,
	current?: { id: string; title: string; channel: string; facts?: SongFacts },
): Seed[] {
	const seeds: Seed[] = [];
	const channels = new Set<string>();
	if (current) {
		seeds.push({ ...current, score: Number.POSITIVE_INFINITY });
		channels.add(artistKey(current));
	}
	for (const track of scoreTracks(events, now)) {
		if (seeds.length >= count) break;
		if (track.score <= 0) break;
		if (seeds.some((seed) => seed.id === track.id)) continue;
		const key = artistKey(track);
		if (key && channels.has(key)) continue;
		channels.add(key);
		seeds.push(track);
	}
	return seeds;
}

/** A search query for a seed: its title with the upload noise taken off. */
export function seedQuery(seed: { title: string; channel: string }): string {
	const title = songTitle(seed.title);
	const channel = cleanChannel(seed.channel);
	// The artist is often in the title already ("Artist - Song")
	if (!channel || title.toLowerCase().includes(channel.toLowerCase()))
		return title;
	return `${title} ${channel}`;
}

/**
 * Rank everything the seeds' searches found.
 *
 * `results` is one list per seed, in the seeds' order, each in YouTube's
 * order. `recentIds` are tracks heard lately; `recentTitles` are their titles,
 * so a re-upload of one is caught too.
 */
export function rankCandidates(
	seeds: Seed[],
	results: Candidate[][],
	options: {
		recentIds: Set<string>;
		recentTitles: Set<string>;
		affinity: Map<string, number>;
		/** Every track in the history, however old: heard before ranks lower. */
		heardIds?: Set<string>;
		/** The songs heard lately, by `workKey`: so a cover or a retitled upload of one is caught. */
		recentWorks?: Set<string>;
		/** From {@link genreTaste}. */
		genres?: Map<string, number>;
		/** Do not rank covers lower: these listeners play them. */
		coversWelcome?: boolean;
	},
): RankedCandidate[] {
	const ranked = new Map<string, RankedCandidate>();
	// A new release is searched for by its own name, to be found
	const played = seeds.filter((seed) => !seed.release);
	const seedTitles = new Set(played.map((seed) => songKey(seed.title)));
	const seedWorks = new Set(played.flatMap((seed) => (seed.facts ? [workKey(seed.facts.info)] : [])));
	results.forEach((list, seedIndex) => {
		const seed = seeds[seedIndex];
		if (!seed) return;
		list.forEach((video, position) => {
			if (!video.id || options.recentIds.has(video.id)) return;
			if (
				video.durationInSec < MIN_SONG_SEC ||
				video.durationInSec > MAX_SONG_SEC
			)
				return;
			const key = songKey(video.title);
			// The seed itself again, or something heard lately, re-uploaded
			if (seedTitles.has(key) || options.recentTitles.has(key)) return;
			if (looksLikeCompilation(video.title)) return;
			const work = video.facts && workKey(video.facts.info);
			if (work && (seedWorks.has(work) || options.recentWorks?.has(work))) return;
			if (seed.release && !isRelease(video, seed.release)) return;
			// Higher in a search, higher here; the first seed counts most
			const found = (1 / (1 + position * 0.3)) * (1 / (1 + seedIndex * 0.15));
			const existing = ranked.get(video.id);
			if (existing) {
				existing.score += found;
				return;
			}
			const liked = likedArtist(options.affinity, video);
			// Liked artists rise; ones mostly skipped sink
			const artist = Math.max(-1, Math.min(1.5, liked * 0.5));
			const heard = options.heardIds?.has(video.id) ? -0.6 : 0;
			const cover = !options.coversWelcome && looksLikeCover(video.title) ? -0.8 : 0;
			ranked.set(video.id, {
				...video,
				score:
					found +
					artist +
					heard +
					cover +
					freshness(video.ageDays) +
					genreBonus(options.genres, video.facts?.genres),
				because: seed.id.startsWith("new:")
					? `New from ${seed.channel}`
					: `Because you played ${songTitle(seed.title)}`,
				seedId: seed.id,
			});
		});
	});
	// One song per title: the best ranked version wins
	const byTitle = new Map<string, RankedCandidate>();
	for (const candidate of ranked.values()) {
		const key = songKey(candidate.title);
		const kept = byTitle.get(key);
		if (!kept || kept.score < candidate.score) byTitle.set(key, candidate);
	}
	// And one per song where it is known under several titles
	const works = new Set<string>();
	return [...byTitle.values()]
		.sort((a, b) => b.score - a.score)
		.filter(({ facts }) => {
			if (!facts) return true;
			const work = workKey(facts.info);
			if (works.has(work)) return false;
			works.add(work);
			return true;
		});
}

/** Whether a search result is the new song it was searched for: its name in the title, and its artist's. */
function isRelease(video: Candidate, release: NewRelease): boolean {
	const title = normalize(video.title);
	if (!title.includes(normalize(release.title))) return false;
	const channel = normalize(video.channel);
	return [release.artist, ...(release.artistNames ?? [])]
		.map(normalize)
		.some((artist) => artist && (title.includes(artist) || channel.includes(artist)));
}

/** Whether covers are a good part of what these listeners play, a third or more. */
export function likesCovers(events: ListenEvent[], now: number): boolean {
	let all = 0;
	let covers = 0;
	for (const event of events) {
		const weight = listenWeight(event, now);
		if (event.skipped || event.radio) continue;
		all += weight;
		if (looksLikeCover(event.title)) covers += weight;
	}
	return all > 0 && covers / all >= 1 / 3;
}

/** A bonus for a recent upload: most for this week, none past half a year. */
export function freshness(ageDays: number | undefined): number {
	if (ageDays === undefined || ageDays < 0 || ageDays > NEW_SONG_DAYS) return 0;
	return 0.8 * (1 - ageDays / NEW_SONG_DAYS);
}

/** The most liked artists, best first, by {@link artistKey}. */
export function likedArtists(affinity: Map<string, number>, count = DISCOVERY_ARTISTS): string[] {
	return [...affinity.entries()]
		.filter(([key, score]) => score > 0.5 && !key.startsWith("channel:"))
		.sort((a, b) => b[1] - a[1])
		.slice(0, count)
		.map(([key]) => key);
}

/** How many of one artist's new songs are searched for at a time. */
const RELEASES_PER_ARTIST = 2;

/**
 * Seeds that look for the liked artists' new songs. `releases` gives what an
 * artist brought out lately, newest first, as far as MusicBrainz knows. Songs
 * in `heard` (by `releaseKey`) are left out. People fill MusicBrainz in by
 * hand, so with none left a search for "new song" has to do.
 */
export function discoverySeeds(
	affinity: Map<string, number>,
	names: Map<string, string>,
	now: number,
	releases: (key: string) => NewRelease[] | undefined = () => undefined,
	heard: Set<string> = new Set(),
): Seed[] {
	return likedArtists(affinity).flatMap((key): Seed[] => {
		const artist = cleanChannel(names.get(key) ?? key);
		const score = affinity.get(key) ?? 0;
		const fresh = (releases(key) ?? []).filter((release) => !heard.has(releaseKey(key, release.title)));
		if (!fresh.length) {
			const year = new Date(now).getFullYear();
			return [{ id: `new:${key}`, title: `${artist} new song ${year}`, channel: artist, score }];
		}
		return fresh.slice(0, RELEASES_PER_ARTIST).map((release) => ({
			id: `new:${key}`,
			title: release.title,
			channel: release.artist,
			score,
			release,
		}));
	});
}

/** One artist's song, to tell whether a release was heard. The same as `workKey` for a known artist. */
export function releaseKey(key: string, title: string) {
	return `${normalize(title)}|${key.replace(/^mb:/, "")}`;
}

/** "3 weeks ago" as days; undefined for anything else. */
export function agoToDays(ago: string | undefined): number | undefined {
	const match = ago?.match(/(\d+)\s*(second|minute|hour|day|week|month|year)/i);
	if (!match) return undefined;
	const n = Number(match[1]);
	const unit = match[2]!.toLowerCase();
	const days: Record<string, number> = {
		second: 0,
		minute: 0,
		hour: 0,
		day: 1,
		week: 7,
		month: 30,
		year: 365,
	};
	return n * (days[unit] ?? 0);
}

/**
 * Pick one of the best, not always the best, so the radio does not play the
 * same chain of songs every time it starts from the same place. `random` is a
 * number from 0 to 1.
 */
export function choose<T>(ranked: T[], random: number, top = 3): T | null {
	const pool = ranked.slice(0, top);
	if (!pool.length) return null;
	return pool[Math.min(pool.length - 1, Math.floor(random * pool.length))] ?? null;
}

/** Pick up to `count` different ones, each the way {@link choose} does. */
export function chooseSeveral<T>(ranked: T[], count: number, random: () => number): T[] {
	const left = [...ranked];
	const picks: T[] = [];
	while (picks.length < count) {
		const pick = choose(left, random());
		if (pick === null) break;
		left.splice(left.indexOf(pick), 1);
		picks.push(pick);
	}
	return picks;
}

/** The ids and titles heard lately, to keep out of the next picks. */
export function recentlyHeard(events: ListenEvent[], extraIds: string[] = []) {
	const recent = events.slice(-RECENT_WINDOW);
	return {
		recentIds: new Set([...recent.map((event) => event.id), ...extraIds]),
		recentTitles: new Set(recent.map((event) => songKey(event.title))),
		recentWorks: new Set(recent.flatMap((event) => (event.facts ? [workKey(event.facts.info)] : []))),
	};
}

const NOISE =
	/[([【「][^)\]】」]*(official|lyric|video|audio|mv|m\/v|hd|4k|visuali[sz]er|live|remaster|歌詞|中字|字幕)[^)\]】」]*[)\]】」]/gi;
const TRAILING_NOISE =
	/\s*[-|｜/]\s*(official|lyrics?|music video|audio|mv)\b.*$/i;

/** A title with "(Official Video)" and the like taken off. */
export function songTitle(title: string): string {
	return title
		.replace(NOISE, " ")
		.replace(TRAILING_NOISE, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** The same song, however it was uploaded, gives the same key. */
export function songKey(title: string): string {
	return songTitle(title)
		.toLowerCase()
		.replace(/\b(feat|ft)\.?\s.*$/, "")
		.replace(/[^\p{L}\p{N}]+/gu, "");
}

/** "ArtistVEVO" and "Artist - Topic" are the same artist as "Artist". */
export function cleanChannel(channel: string): string {
	return channel
		.replace(/\s*-\s*topic$/i, "")
		.replace(/vevo$/i, "")
		.replace(/\s*official$/i, "")
		.trim();
}

export function channelKey(channel: string): string {
	return cleanChannel(channel).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function looksLikeCompilation(title: string): boolean {
	return /\b(playlist|full album|top \d+|best of|\d+\s*hours?|mix 20\d\d|nonstop|compilation)\b/i.test(
		title,
	);
}
