import { getYouTubeVideoId, searchYouTube, type YouTubeVideo } from "../youtube";
import { logger } from "../log/logger";
import type { CustomAudioPlayer } from "../custom";
import { reviewAhead } from "../aiReview";
import { tooLongHere } from "../moderation";
import { songBanFor, songFacts } from "../songBan";
import { guildHistory, historyFor, listenersOf } from "./listenHistory";
import {
	agoToDays,
	channelAffinity,
	channelKey,
	chooseSeveral,
	discoverySeeds,
	localReason,
	pickSeeds,
	rankCandidates,
	recentlyHeard,
	seedQuery,
	type Candidate,
	type RankedCandidate,
} from "./radioPlan";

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

function toCandidate(video: YouTubeVideo): Candidate {
	return {
		id: video.id,
		url: video.url,
		title: video.title,
		channel: video.channel.name,
		durationInSec: video.durationInSec,
		ageDays: agoToDays(video.ago),
	};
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
		/** Ids or URLs to leave out, such as what is already queued. */
		exclude?: string[];
		now?: number;
	} = {},
): Promise<RankedCandidate[]> {
	const now = options.now ?? Date.now();
	const events = historyFor(guildId, listeners);
	const currentId = options.current && getYouTubeVideoId(options.current.url);
	const current =
		options.current && currentId
			? { id: currentId, title: options.current.title, channel: options.current.channel }
			: undefined;
	const affinity = channelAffinity(events, now);
	const names = new Map(events.map((e) => [channelKey(e.channel), e.channel]));
	const seeds = [
		...pickSeeds(events, now, HISTORY_SEEDS, current),
		...discoverySeeds(affinity, names, new Date(now).getFullYear()),
	];
	if (!seeds.length) return [];
	const results = await Promise.all(
		seeds.map((seed) =>
			searchYouTube(seedQuery(seed))
				.then((videos) => videos.map(toCandidate))
				.catch(() => [] as Candidate[]),
		),
	);
	const excludeIds = (options.exclude ?? [])
		.map((item) => getYouTubeVideoId(item) ?? item)
		.concat(currentId ? [currentId] : []);
	return rankCandidates(seeds, results, {
		...recentlyHeard(events, excludeIds),
		affinity,
		heardIds: new Set(events.map((e) => e.id)),
	});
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

/** What the player has queued, played or had removed this session, to leave out. */
function excludeOf(player: CustomAudioPlayer | undefined) {
	if (!player) return [];
	return [
		...player.history,
		...[...player.queue, ...player.radioQueue].map((item) => item.url),
		...player.radioRemoved,
	];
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
		channels: new Set(
			played
				.map((e) => channelKey(e.channel))
				.concat(current?.channel ? [channelKey(current.channel)] : []),
		),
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
			{ current, exclude: excludeOf(player) },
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
			exclude: excludeOf(player),
		});
		// The radio may have been turned off, or the player stopped, meanwhile
		if (player.closed || player.generation !== generation || !player.radioOn) return;
		// Songs queued, played or removed during the search
		const taken = new Set(excludeOf(player).map((url) => getYouTubeVideoId(url) ?? url));
		const playable = ranked.filter(
			(track) =>
				!taken.has(track.id) &&
				!songBanFor(guildId, songFacts(track.url, track.title, track.id)) &&
				!tooLongHere(guildId, track.durationInSec),
		);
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
