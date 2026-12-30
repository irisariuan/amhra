import { getYouTubeMix, getYouTubeVideoId, searchYouTube, seenVideoNames, type YouTubeVideo } from "../youtube";
import { logger } from "../log/logger";
import type { CustomAudioPlayer } from "../custom";
import { reviewAhead } from "../aiReview";
import { tooLongHere } from "../moderation";
import { songBanFor, songFacts } from "../songBan";
import { knownGenres, knownSong, learnMore, learnSong, newReleases } from "../songInfo";
import { workKey } from "../songInfoPlan";
import { guildHistory, historyFor, listenersOf } from "./listenHistory";
import {
	agoToDays,
	artistKey,
	artistName,
	artistQuery,
	channelAffinity,
	chooseSeveral,
	discoverySeeds,
	genreTaste,
	likesCovers,
	localReason,
	pickSeeds,
	RECENT_WINDOW,
	RECENT_WINDOW_SHORT,
	rankCandidates,
	recentlyHeard,
	scoreTracks,
	type Seed,
	seedQuery,
	type Candidate,
	type RankedCandidate,
	type SongFacts,
} from "./radioPlan";
import { isSameSong, readSong, type SongVideo } from "./sameSong";

const log = logger("player");

export interface Suggestion {
	url: string;
	title: string;
	durationInSec: number;
	channel?: string;
	/**
	 * Why it is suggested: "Because you played …" or "New from …", naming only
	 * songs and artists played in this server; otherwise "Based on your listening".
	 */
	reason?: string;
}

/** Tracks searched from history, plus the newest songs of liked artists. */
const HISTORY_SEEDS = 4;

/** Songs looked up for each round of picks: the best liked and best ranked ones not known yet. */
const LEARN_LIKED = 5;
const LEARN_RANKED = 10;

/** What is known of a video by now. Never waits: what is not known is looked up for the next time. */
function factsOf(id: string): { facts?: SongFacts } {
	const info = knownSong(id);
	return info ? { facts: { info, genres: knownGenres(info.artistId) } } : {};
}

/** Look up, in the background, the first `count` of these that are not known yet. */
function learn(
	songs: { id: string; title: string; channel: string; durationInSec?: number }[],
	count: number,
) {
	const unknown = songs.filter(({ id }) => knownSong(id) === undefined).slice(0, count);
	for (const song of unknown) void learnSong(song);
	for (const { id } of songs.slice(0, count)) {
		const info = knownSong(id);
		if (info) learnMore(info);
	}
}

function toCandidate(video: YouTubeVideo): Candidate {
	return {
		...factsOf(video.id),
		id: video.id,
		url: video.url,
		title: video.title,
		channel: video.channel.name,
		durationInSec: video.durationInSec,
		ageDays: agoToDays(video.ago),
	};
}

/** What YouTube has for a seed: its mix, or else songs by its artist. A search only for new songs. */
async function findFor(seed: Seed): Promise<Candidate[]> {
	try {
		if (seed.id.startsWith("new:")) return (await searchYouTube(seedQuery(seed))).map(toCandidate);
		const mix = await getYouTubeMix(seed.id);
		return (mix.length ? mix : await searchYouTube(artistQuery(seed))).map(toCandidate);
	} catch {
		return [];
	}
}

/**
 * Songs for a guild, from what it and the people listening have played, and
 * from what its liked artists released lately. Best first.
 */
export async function recommend(
	guildId: string,
	listeners: string[],
	options: {
		current?: { url: string; title: string; channel: string };
		/** Songs to leave out in every version, whatever happens: what is on or waiting. */
		waiting?: (SongVideo & { url: string })[];
		/** Ids or URLs played before, to leave out unless nothing else is left. */
		played?: string[];
		/** Songs that may be picked at all; all of them without it. */
		allowed?: (track: Candidate) => boolean;
		now?: number;
	} = {},
): Promise<RankedCandidate[]> {
	const now = options.now ?? Date.now();
	const events = historyFor(guildId, listeners).map((event) => ({ ...event, ...factsOf(event.id) }));
	const currentId = options.current && getYouTubeVideoId(options.current.url);
	const current =
		options.current && currentId
			? {
					id: currentId,
					title: options.current.title,
					channel: options.current.channel,
					...factsOf(currentId),
				}
			: undefined;
	const affinity = channelAffinity(events, now);
	const names = new Map(events.map((e) => [artistKey(e), artistName(e)]));
	const works = new Set(events.flatMap((e) => (e.facts ? [workKey(e.facts.info)] : [])));
	const seeds = [
		...pickSeeds(events, now, HISTORY_SEEDS, current),
		...discoverySeeds(
			affinity,
			names,
			now,
			(key) => (key.startsWith("mb:") ? newReleases(key.slice("mb:".length), now) : undefined),
			works,
		),
	];
	learn(scoreTracks(events, now).filter((track) => track.score > 0), LEARN_LIKED);
	if (!seeds.length) return [];
	const allowed = options.allowed ?? (() => true);
	const results = (await Promise.all(seeds.map(findFor))).map((list) => list.filter(allowed));
	const idOf = (url: string) => getYouTubeVideoId(url) ?? url;
	const waiting = [...(options.waiting ?? []), ...(options.current ? [{ ...options.current, ...current }] : [])];
	const waitingIds = waiting.map(({ url }) => idOf(url));
	const waitingSongs = waiting.map(readSong);
	const rank = (playedIds: string[], window: number, seedsAgain: boolean) => {
		const { recentIds, recentSongs } = recentlyHeard(events, [...waitingIds, ...playedIds], window);
		return rankCandidates(seeds, results, {
			recentIds,
			recentSongs: [...waitingSongs, ...recentSongs],
			seedsAgain,
			affinity,
			heardIds: new Set(events.map((e) => e.id)),
			genres: genreTaste(events, now),
			coversWelcome: likesCovers(events, now),
		});
	};
	let ranked = rank((options.played ?? []).map(idOf), RECENT_WINDOW, false);
	// Everything found was heard lately: rather a song from a while ago than silence
	if (!ranked.length) ranked = rank([], RECENT_WINDOW_SHORT, true);
	learn(ranked, LEARN_RANKED);
	return ranked;
}

/** What the player is on now, as the radio wants it. */
function currentOf(player: CustomAudioPlayer | undefined) {
	const playing = player?.nowPlaying;
	if (!playing) return undefined;
	return {
		url: playing.url,
		title: playing.title,
		channel: playing.channel?.name ?? "",
	};
}

/** What the player has queued, on the radio's list, or had taken off that: no version of these is wanted. */
function waitingOf(player: CustomAudioPlayer | undefined): (SongVideo & { url: string })[] {
	if (!player) return [];
	const items: { url: string; title?: string; channel?: string }[] = [
		...player.queue,
		...player.radioQueue,
		...[...player.radioRemoved].map((url) => ({ url })),
	];
	return items.map((item) => ({ url: item.url, ...songOf(item) }));
}

/** What is known of a song in a list, which may have been added as a link only. */
function songOf({ url, title, channel }: { url: string; title?: string; channel?: string }): SongVideo {
	const seen = seenVideoNames(url);
	return {
		title: title ?? seen?.title ?? "",
		channel: channel ?? seen?.channel ?? "",
		...factsOf(getYouTubeVideoId(url) ?? url),
	};
}

/**
 * What this guild has played, so a reason never names another server's song
 * (see `localReason`).
 */
function playedHere(guildId: string, current: ReturnType<typeof currentOf>) {
	const played = guildHistory(guildId);
	const currentId = current && getYouTubeVideoId(current.url);
	return {
		ids: new Set(played.map((e) => e.id).concat(currentId ? [currentId] : [])),
		artists: new Set([
			...played.map((e) => artistKey({ ...e, ...factsOf(e.id) })),
			...(current && currentId ? [artistKey({ ...current, ...factsOf(currentId) })] : []),
		]),
	};
}

/** Suggestions for the dashboard's panel. Best-effort: empty on any failure. */
export async function getSuggestions(
	player: CustomAudioPlayer | undefined,
	guildId: string,
	limit = 10,
): Promise<Suggestion[]> {
	try {
		const current = currentOf(player);
		const ranked = await recommend(
			guildId,
			listenersOf(player),
			{ current, waiting: waitingOf(player), played: player?.history },
		);
		const local = playedHere(guildId, current);
		return ranked.slice(0, limit).map((track) => ({
			url: track.url,
			title: track.title,
			durationInSec: track.durationInSec,
			channel: track.channel || undefined,
			reason: localReason(track, local),
		}));
	} catch (err) {
		log.warn("Could not fetch suggestions", { error: err });
		return [];
	}
}

/** Whether a song is on or waiting in the player already, in any version. */
function takenBy(player: CustomAudioPlayer) {
	const current = currentOf(player);
	const songs = [...waitingOf(player), ...(current ? [{ url: current.url, ...songOf(current) }] : [])];
	const ids = new Set(songs.map(({ url }) => getYouTubeVideoId(url) ?? url));
	const read = songs.map(readSong);
	return (track: SongVideo & { id: string }) => {
		if (ids.has(track.id)) return true;
		const song = readSong(track);
		return read.some((one) => isSameSong(one, song));
	};
}

/** Take songs off the radio's list that someone has since put on or queued in another version. */
function dropOtherVersions(player: CustomAudioPlayer) {
	if (!player.radioQueue.length) return;
	const picks = player.radioQueue;
	const current = currentOf(player);
	const songs = [...player.queue, ...(current ? [current] : [])].map((item) => readSong(songOf(item)));
	player.radioQueue = picks.filter((pick) => {
		const song = readSong(songOf(pick));
		return !songs.some((one) => isSameSong(one, song));
	});
}

/** How many songs the radio keeps ready behind the queue. */
export const RADIO_AHEAD = 5;

/**
 * Players the radio is already looking for songs for, and that search. A
 * second caller (a skip during the search) waits for it instead of giving up,
 * unless the player was reset since: that search comes to nothing.
 */
const picking = new WeakMap<CustomAudioPlayer, { generation: number; search: Promise<void> }>();

/**
 * Radio mode: keep a few recommended songs ready, in a list of their own
 * behind the queue. They play only once the queue is empty, and the first is
 * fetched by then. Returns whether the radio has a song to play.
 */
export async function topUpRadio(player: CustomAudioPlayer): Promise<boolean> {
	// Nobody in the channel to play to: 24/7 mode starts it again once
	// someone joins
	if (!player.radioOn || listenersOf(player).length === 0) return false;
	dropOtherVersions(player);
	if (player.radioQueue.length < RADIO_AHEAD) {
		let busy = picking.get(player);
		if (busy?.generation !== player.generation) {
			const started = { generation: player.generation, search: pickFor(player) };
			busy = started;
			picking.set(player, started);
			void started.search.then(() => {
				if (picking.get(player) === started) picking.delete(player);
			});
		}
		// With one ready there is nothing to wait for
		if (!player.radioQueue.length) await busy.search;
	}
	player.prefetchRadio();
	return player.radioOn && player.radioQueue.length > 0;
}

async function pickFor(player: CustomAudioPlayer): Promise<void> {
	const { guildId, generation } = player;
	try {
		const current = currentOf(player);
		const ranked = await recommend(guildId, listenersOf(player), {
			current,
			waiting: waitingOf(player),
			played: player.history,
			allowed: (track) =>
				!songBanFor(guildId, songFacts(track.url, track.title, track.id)) &&
				!tooLongHere(guildId, track.durationInSec),
		});
		// The radio may have been turned off, or the player stopped, meanwhile
		if (player.closed || player.generation !== generation || !player.radioOn) return;
		// Songs queued, started or removed during the search
		const taken = takenBy(player);
		const playable = ranked.filter((track) => !taken(track));
		const local = playedHere(guildId, current);
		for (const pick of chooseSeveral(playable, RADIO_AHEAD - player.radioQueue.length, Math.random)) {
			player.radioQueue.push({
				url: pick.url,
				repeating: false,
				title: pick.title,
				durationMs: pick.durationInSec * 1000,
				channel: pick.channel || undefined,
				reason: localReason(pick, local),
			});
			log.info(`Radio picked "${pick.title}" (${pick.because})`, { guild: guildId });
		}
		player.prefetchRadio();
		reviewAhead(player);
	} catch (err) {
		log.warn("Radio could not pick a song", { guild: guildId, error: err });
	}
}
