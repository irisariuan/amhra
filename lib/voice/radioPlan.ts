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
 */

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
}

/** A track to search from, and why. */
export interface Seed {
	id: string;
	title: string;
	channel: string;
	score: number;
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
}

export interface RankedCandidate extends Candidate {
	score: number;
	/** Why, in words: "Because you played …" or "New from …". */
	because: string;
	/** The seed the reason names: its video id ("new:…" for a new-release search) and channel. */
	seedId: string;
	seedChannel: string;
}

/** Said instead of a reason that would name a song or artist from another server. */
export const PRIVATE_REASON = "Based on your listening";

/**
 * The reason to show in a guild. A seed can come from a listener's plays in
 * another server, so a reason only names its song or artist when this guild
 * played it too (or it is playing now); otherwise it says PRIVATE_REASON.
 * `ids` are video ids and `channels` are channelKey()s known in this guild.
 */
export function localReason(
	track: Pick<RankedCandidate, "because" | "seedId" | "seedChannel">,
	local: { ids: Set<string>; channels: Set<string> },
): string {
	const known = track.seedId.startsWith("new:")
		? local.channels.has(channelKey(track.seedChannel))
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
		};
		seed.score += listenWeight(event, now);
		byId.set(event.id, seed);
	}
	return [...byId.values()].sort((a, b) => b.score - a.score);
}

/** How much the listeners like each artist: positive likes, negative skips. */
export function channelAffinity(
	events: ListenEvent[],
	now: number,
): Map<string, number> {
	const affinity = new Map<string, number>();
	for (const event of events) {
		const key = channelKey(event.channel);
		if (!key) continue;
		affinity.set(key, (affinity.get(key) ?? 0) + listenWeight(event, now));
	}
	return affinity;
}

/**
 * The tracks to search from: the one playing now, then the best scored, one
 * per artist, up to `count`.
 */
export function pickSeeds(
	events: ListenEvent[],
	now: number,
	count: number,
	current?: { id: string; title: string; channel: string },
): Seed[] {
	const seeds: Seed[] = [];
	const channels = new Set<string>();
	if (current) {
		seeds.push({ ...current, score: Number.POSITIVE_INFINITY });
		channels.add(channelKey(current.channel));
	}
	for (const track of scoreTracks(events, now)) {
		if (seeds.length >= count) break;
		if (track.score <= 0) break;
		if (seeds.some((seed) => seed.id === track.id)) continue;
		const key = channelKey(track.channel);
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
	},
): RankedCandidate[] {
	const ranked = new Map<string, RankedCandidate>();
	const seedTitles = new Set(seeds.map((seed) => songKey(seed.title)));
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
			// Higher in a search, higher here; the first seed counts most
			const found = (1 / (1 + position * 0.3)) * (1 / (1 + seedIndex * 0.15));
			const existing = ranked.get(video.id);
			if (existing) {
				existing.score += found;
				return;
			}
			const liked = options.affinity.get(channelKey(video.channel)) ?? 0;
			// Liked artists rise; ones mostly skipped sink
			const artist = Math.max(-1, Math.min(1.5, liked * 0.5));
			const heard = options.heardIds?.has(video.id) ? -0.6 : 0;
			ranked.set(video.id, {
				...video,
				score: found + artist + heard + freshness(video.ageDays),
				because: seed.id.startsWith("new:")
					? `New from ${seed.channel}`
					: `Because you played ${songTitle(seed.title)}`,
				seedId: seed.id,
				seedChannel: seed.channel,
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
	return [...byTitle.values()].sort((a, b) => b.score - a.score);
}

/** A bonus for a recent upload: most for this week, none past half a year. */
export function freshness(ageDays: number | undefined): number {
	if (ageDays === undefined || ageDays < 0 || ageDays > NEW_SONG_DAYS) return 0;
	return 0.8 * (1 - ageDays / NEW_SONG_DAYS);
}

/**
 * Seeds that look for new releases: the most liked artists, each searched for
 * their latest songs this year. `taken` are artists already seeded, which are
 * skipped so the searches cover more ground.
 */
export function discoverySeeds(
	affinity: Map<string, number>,
	names: Map<string, string>,
	year: number,
	count = DISCOVERY_ARTISTS,
): Seed[] {
	return [...affinity.entries()]
		.filter(([, score]) => score > 0.5)
		.sort((a, b) => b[1] - a[1])
		.slice(0, count)
		.map(([key, score]) => {
			const artist = cleanChannel(names.get(key) ?? key);
			return {
				id: `new:${key}`,
				title: `${artist} new song ${year}`,
				channel: artist,
				score,
			};
		});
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
