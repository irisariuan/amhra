import { getYouTubeVideoId, searchYouTube, type YouTubeVideo } from "../youtube";
import { logger } from "../log/logger";
import type { CustomAudioPlayer } from "../custom";
import { helperKeepsRadio } from "./alwaysOnSetting";
import { guildHistory, historyFor, listenersOf, markRadioPick } from "./listenHistory";
import {
	agoToDays,
	channelAffinity,
	channelKey,
	choose,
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

/** What the player has queued and played this session, to leave out. */
function excludeOf(player: CustomAudioPlayer | undefined) {
	if (!player) return [];
	return [...player.history, ...player.queue.map((item) => item.url)];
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
		// What this guild has played, so a reason never names another server's song
		const played = guildHistory(guildId);
		const currentId = current && getYouTubeVideoId(current.url);
		const local = {
			ids: new Set(
				played.map((e) => e.id).concat(currentId ? [currentId] : []),
			),
			channels: new Set(
				played
					.map((e) => channelKey(e.channel))
					.concat(current?.channel ? [channelKey(current.channel)] : []),
			),
		};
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

/**
 * Players the radio is already looking for a song for, and that search. A
 * second caller (a skip during the search) waits for it instead of giving up.
 */
const picking = new WeakMap<CustomAudioPlayer, Promise<string | null>>();

/**
 * Radio mode: queue one recommended song when the queue has run out, so the
 * next is already waiting (and fetched) before the current one ends.
 * Returns the URL queued, or null.
 */
export async function topUpRadio(
	player: CustomAudioPlayer,
): Promise<string | null> {
	if (
		(player.helper && !helperKeepsRadio(player)) ||
		player.queueId !== 1 ||
		!player.customSetting.autoSuggest ||
		player.queue.length > 0 ||
		// Nobody in the channel to play to: 24/7 mode starts it again once
		// someone joins
		listenersOf(player).length === 0
	)
		return null;
	const busy = picking.get(player);
	if (busy) return busy;
	const search = pickFor(player);
	picking.set(player, search);
	search.finally(() => picking.delete(player));
	return search;
}

async function pickFor(player: CustomAudioPlayer): Promise<string | null> {
	try {
		const ranked = await recommend(player.guildId, listenersOf(player), {
			current: currentOf(player),
			exclude: excludeOf(player),
		});
		const pick = choose(ranked, Math.random());
		// Something may have been queued, or the radio turned off, meanwhile
		if (
			!pick ||
			player.closed ||
			player.queue.length > 0 ||
			!player.customSetting.autoSuggest
		)
			return null;
		markRadioPick(player.voiceKey, pick.url);
		player.addToQueue(pick.url);
		const last = player.queue.at(-1);
		if (last) {
			last.title = pick.title;
			last.durationMs = pick.durationInSec * 1000;
		}
		log.info(`Radio queued "${pick.title}" (${pick.because})`, { guild: player.guildId });
		return pick.url;
	} catch (err) {
		log.warn("Radio could not pick a song", { guild: player.guildId, error: err });
		return null;
	}
}
