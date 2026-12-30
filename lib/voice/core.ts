import {
    Guild,
    type APIInteractionGuildMember,
    type CacheType,
    type Channel,
    type CommandInteraction,
    type GuildMember,
    type VoiceBasedChannel,
    type VoiceChannel,
} from "discord.js";
import "dotenv/config";
import {
	getYouTubeVideoId,
	getYouTubeVideoInfo,
	isYouTubePlaylist,
	isYouTubeVideo,
	type YouTubeVideoInfo,
} from "../youtube";
import { CustomAudioPlayer, type CustomClient, type Resource } from "../custom";
import { Language } from "../interaction";
import { logger } from "../log/logger";
import { event } from "../server/event";
import { serverLocked } from "../serverSetting";
import { getSegments, SegmentCategory, sendSkipMessage } from "./segment";
import { LoadDropped } from "./loading";
import { bindStallWatch, tellLoadFailed } from "./stallWatch";
import { topUpRadio } from "./suggest";
import { recordSkip } from "./listenHistory";
import { clampGap, gapBefore } from "./queuePlan";
import { addQueue, allExtraQueues, extraQueues, findQueue, removeQueue } from "./queues";
import {
	connectionByKey,
	getNativeConnection,
	helperConnectionIn,
	guildOfKey,
	helperOfKey,
	joinVoiceNative,
	nativeNoCache,
	voiceProblem,
	voiceReady,
	type NativeConnection,
} from "./native";
import { nativeFetchReady } from "./nativeFetch";
import { helperHasLeft, helperPlayers } from "../fleet/players";
import { scopedChannel, withoutVoiceScope } from "../fleet/scope";
import { TooLargeToCacheError, markUsed } from "./cache";

const log = logger("player");

/** A bot's seat in a voice channel, to ask about or to leave. */
export type VoiceHandle = NativeConnection;

/** Asked to join voice, or to play there, while the Rust voice program is missing or does not start. */
export class VoiceUnavailable extends Error {
	constructor() {
		super("The Rust voice program is missing or does not start; the log says why");
		this.name = "VoiceUnavailable";
	}
}

export function disconnectConnection(connection: VoiceHandle) {
	connection.disconnect();
	connection.destroy();
}

function createAudioPlayer(
	guildId: string,
	channel: Channel | null,
	queueId = 1,
	helper: CustomAudioPlayer["helper"] = null,
) {
	//create a player and initialize it if there isn't one
	const player = new CustomAudioPlayer(guildId, channel, queueId, helper);

	// Nothing arms a leave timer here any more: lib/voice/leave.ts sweeps every
	// player and decides from the state it finds. See leavePlan.ts for why.

	//continue to play song after ending one
	player.onSongEnd = () => void advance(player);
	return player;
}

/**
 * A track ended: move on to the next one, straight away or after the gap
 * before it. The same for every queue a guild has.
 */
async function advance(player: CustomAudioPlayer) {
	const after = player.skipping ? "skip" : "song";
	player.skipping = false;
	// An early skip tells the radio this one was not liked
	if (after === "skip" && player.queueId === 1) recordSkip(player.guildId, Date.now(), player.voiceKey);
	// Radio mode: normally its songs are picked as one starts (below);
	// this catches the radio having none ready when the queue runs out.
	const { nowPlaying: ended, generation } = player;
	if (!player.upNext && ended) {
		await topUpRadio(player);
		// Stopped, or another song started, while the radio looked: that goes on from there
		if (player.generation !== generation || player.loading || player.nowPlaying !== ended) return;
	}
	if (!player.upNext) {
		log.info(`Queue ${player.queueId} finished`, { guild: player.guildId });
		return player.endPlayback();
	}
	if (gapBefore(after, player.gapMs, player.upNext) > 0) {
		// Silent until the sweep below finds the next song due
		player.endPlayback();
		player.wait = { from: Date.now(), after };
		return;
	}
	await playNext(player);
}

/** Take the song that is up next and play it. */
export async function playNext(player: CustomAudioPlayer) {
	const next = player.shiftQueue();
	const failed = (url: string) => {
		player.endPlayback();
		player.goOnAfterFailure(url);
		tellLoadFailed(player, url, next?.title);
	};
	try {
		const nextUrl = next?.url;
		if (!nextUrl) {
			log.debug("Nothing left to play", { guild: player.guildId });
			return player.endPlayback();
		}
		const resource = await player.load(next);
		if (!resource) {
			log.error(`Could not load ${nextUrl}; moving on`, { guild: player.guildId });
			// Moved on from, as a skip would, rather than leaving the queue stuck
			failed(nextUrl);
			return;
		}
		// Refused (banned, AI review, a play limit): it has already moved on
		if (!player.playResource(resource)) return;
		event.emit("songInfo", nextUrl);
		if (resource.segments && player.customSetting.autoSkipSegment) {
			await player.skipCurrentSegment();
			if (!(await sendSkipMessage(player))) {
				log.debug("No skip message sent for the next song", { guild: player.guildId });
			}
		}
	} catch (error) {
		// Skipped, stopped, or overtaken by another song: whatever did that goes on from there
		if (error instanceof LoadDropped) return;
		log.error("Could not play the next song", { guild: player.guildId, error });
		if (next) failed(next.url);
		else player.endPlayback();
	}
}

/** How often waiting queues are checked for a song that is due. */
const WAIT_SWEEP_MS = 100;
let waitSweeper: ReturnType<typeof setInterval> | null = null;

/**
 * Start the songs queues are waiting on, as their gaps and lead-ins run out.
 *
 * One sweep for every queue of every guild, rather than a timer per wait: a
 * pause, a skip or a dropped queue then only has to change what the queue
 * waits on, and no timer is ever left to fire into a queue that has gone.
 */
export function bindQueueWaits(client: CustomClient) {
	if (waitSweeper) return;
	const everyQueue = () => [...client.player.values(), ...allExtraQueues(), ...helperPlayers.values()];
	bindStallWatch(everyQueue);
	waitSweeper = setInterval(() => {
		const now = Date.now();
		for (const player of everyQueue()) {
			if (!player.isDue(now)) continue;
			player.wait = null;
			void playNext(player);
		}
	}, WAIT_SWEEP_MS);
	waitSweeper.unref?.();
}

export interface QueueOptions {
	/** Linear, 1 is as recorded. */
	volume?: number;
	gapMs?: number;
	loop?: boolean;
}

/**
 * Open another queue on the bot whose queue 1 is `main`, mixed in over the
 * others. Null when the bot already has as many queues as it may, and when it
 * is a helper that has left.
 */
export function createQueue(
	main: CustomAudioPlayer,
	channel: Channel | null,
	{ volume, gapMs, loop }: QueueOptions = {},
	/** The number to give it, when it is free; the lowest free one otherwise. */
	number?: number,
) {
	if (main.closed || helperHasLeft(main)) return null;
	const { guildId } = main;
	return addQueue(main.voiceKey, number, (n) => {
		const player = createAudioPlayer(guildId, channel, n, main.helper);
		if (gapMs !== undefined) player.gapMs = clampGap(gapMs);
		// A web admin's loop lock keeps new queues as they start
		if (loop && !serverLocked(guildId, "loop")) player.customSetting.looping = true;
		player.setVolume(volume ?? 1);
		return player;
	});
}

/** Drop one of a bot's queues past the first. */
export function closeQueue(player: CustomAudioPlayer) {
	if (removeQueue(player)) player.close();
}

/**
 * Pause every queue the bot has, as a pause that names no queue does.
 * True when queue 1 paused, or any other that was playing or waiting did.
 */
export function pauseAll(main: CustomAudioPlayer) {
	let paused = main.pause();
	for (const queue of extraQueues(main.voiceKey)) {
		if ((queue.busy || queue.wait) && queue.pause()) paused = true;
	}
	return paused;
}

/** Undo `pauseAll`. True when any queue was paused. */
export function unpauseAll(main: CustomAudioPlayer) {
	let resumed = main.unpause();
	for (const queue of extraQueues(main.voiceKey)) {
		if (queue.isPaused && queue.unpause()) resumed = true;
	}
	return resumed;
}

/**
 * The name of the bot a command acts on (its players' `voiceKey`): the helper
 * in the caller's channel, or the main bot.
 */
export function callerKey(guildId: string): string {
	return scopedHelper(guildId)?.key ?? guildId;
}

/** A queue of the bot named `key`, by its number, if it is there. */
export function queueAt(client: CustomClient, key: string, n = 1): CustomAudioPlayer | undefined {
	if (n !== 1) return findQueue(key, n);
	return helperOfKey(key) ? helperPlayers.get(key) : client.player.get(key);
}

/** The voice connection of the bot named `key`, whoever is asking. */
export function connectionAt(key: string): VoiceHandle | undefined {
	return helperOfKey(key) ? connectionByKey(key) : withoutVoiceScope(() => getConnection(key));
}

function queuesOf(client: CustomClient, key: string): CustomAudioPlayer[] {
	const first = queueAt(client, key);
	return [...(first ? [first] : []), ...extraQueues(key)];
}

/** Every queue of the bot a command acts on, queue 1 first. */
export function guildQueues(client: CustomClient, guildId: string): CustomAudioPlayer[] {
	return queuesOf(client, callerKey(guildId));
}

/** Every queue in the server, the main bot's and each helper's, for limits that count per person. */
export function serverQueues(client: CustomClient, guildId: string): CustomAudioPlayer[] {
	const helpers = [...helperPlayers.keys()].filter((key) => guildOfKey(key) === guildId);
	return [guildId, ...helpers].flatMap((key) => queuesOf(client, key));
}

interface GetAudioPlayerOption {
	createPlayer: boolean;
	/**
	 * Which of the bot's queues, as a command's `queue` option names it;
	 * queue 1 when null or left out.
	 */
	queue?: number | null;
}

export function getAudioPlayer(
	client: CustomClient,
	guildId: string,
	channel: Channel | null,
	language: Language,
	option: GetAudioPlayerOption = { createPlayer: true },
): CustomAudioPlayer | null {
	const queue = option.queue ?? 1;
	// A helper sitting in the caller's channel plays for them.
	const helper = scopedHelper(guildId);
	const key = helper?.key ?? guildId;
	const players = helper ? helperPlayers : client.player;
	let first = players.get(key) ?? null;
	if (!first && option.createPlayer) {
		// Made for queue 1 as well when another is asked for: the bot's own
		// state (its volume, the leave sweep) lives on queue 1.
		first = createAudioPlayer(guildId, channel, 1, helper?.helper);
		players.set(key, first);
	}
	let player = first;
	if (queue !== 1) {
		player = findQueue(key, queue) ?? null;
		if (!player && first && option.createPlayer) player = createQueue(first, channel, {}, queue);
	}
	if (channel) player?.setChannel(channel);
	if (player && player.currentLanguage !== language) {
		player.currentLanguage = language;
	}
	return player;
}

export function destroyAudioPlayer(
	client: CustomClient,
	guildId: string,
): boolean {
	const helper = scopedHelper(guildId);
	if (helper) {
		const player = helperPlayers.get(helper.key);
		player?.resetAll();
		// As for the main bot's below
		if (player) player.closed = true;
		return helperPlayers.delete(helper.key);
	}
	// Called by someone in a channel the main bot is not in (a helper's, which
	// may have just left): the main bot's player is not theirs to reset.
	const scoped = scopedChannel(guildId);
	const mainChannel = client.guilds.cache.get(guildId)?.members.me?.voice.channelId;
	if (scoped && mainChannel && mainChannel !== scoped) return false;
	if (client.player.has(guildId)) {
		// reset player to the init status
		const player = client.player.get(guildId);
		player?.resetAll();
		// A /play still searching holds on to it, and must not play on it beside the next one
		if (player) player.closed = true;
		client.player.delete(guildId);
		return true;
	}
	return false;
}

/** The helper seated in the running command's caller's channel, if any. */
export function scopedHelper(guildId: string | null) {
	const channelId = scopedChannel(guildId);
	return guildId && channelId ? helperConnectionIn(guildId, channelId) : undefined;
}

/**
 * Whether the caller of the running command needs a helper: the main bot is in
 * another channel of this server or cannot play now, and no helper is in
 * theirs yet.
 */
export function needsHelper(guild: Guild, channelId: string): boolean {
	if (voiceProblem() === "failing") return !helperConnectionIn(guild.id, channelId);
	const connection = getNativeConnection(guild.id);
	if (!connection) return false;
	// Where it is or is on its way to: Discord says it is there only a moment
	// later, and someone in another channel would take it away meanwhile
	const mainChannel = connection.channelId;
	if (!mainChannel || mainChannel === channelId) return false;
	return !helperConnectionIn(guild.id, channelId);
}

export function getConnection(guildId: string | null): VoiceHandle | undefined {
	if (!guildId) return;
	const helper = scopedHelper(guildId);
	return helper ?? getNativeConnection(guildId);
}

export async function getVideoInfo(
	url: string,
): Promise<YouTubeVideoInfo | null> {
	if (!isVideo(url)) return null;
	if (!getYouTubeVideoId(url)) return null;
	// Cached by ID in getYouTubeVideoInfo, which other callers share
	return getYouTubeVideoInfo(url);
}

/**
 * A song ready to be handed to the sidecar.
 *
 * The sidecar reads the audio itself, so what is needed here is the track's
 * details, its segments, and the cache id to ask for. What this does do is
 * make sure the file is in the cache first, unless the sidecar streams the
 * track: with caching off, one over `DIRECT_STREAM_OVER_MB`, or a livestream.
 */
export async function createResource(
	url: string,
	seek?: number,
	skipCache = false,
): Promise<Resource | null> {
	const detail = (await getVideoInfo(url))?.video_details;
	const id = getYouTubeVideoId(url);
	if (!detail || !id) return null;
	if (!nativeNoCache() && !detail.live) {
		try {
			await nativeFetchReady(id, skipCache);
			await markUsed(id);
		} catch (error) {
			// Too big to cache: the sidecar streams it instead, see nativePlay.
			if (!(error instanceof TooLargeToCacheError)) throw error;
		}
	}

	const segments = await getSegments(id, [SegmentCategory.MusicOffTopic]);
	if (!detail.channel || !detail.title) {
		throw new Error(
			"Resource could not be created due to channel and title missing",
		);
	}
	return {
		videoId: id,
		channel: detail.channel,
		title: detail.title,
		details: detail,
		segments,
		url,
		// What is on air now is the start of a livestream
		startFrom: detail.live ? 0 : (seek ?? 0) * 1000,
	};
}

export function ensureVoiceConnection(
	interaction: CommandInteraction<CacheType>,
) {
	const connection = getConnection(interaction.guildId);
	if (!connection) {
		if (
			!interaction.member ||
			!isGuildMember(interaction.member) ||
			!interaction.member.voice.channel ||
			!interaction.guild
		)
			return null;
		return joinVoice(interaction.member.voice.channel);
	}
	return connection;
}

export function isGuildMember(
	member: GuildMember | APIInteractionGuildMember,
): member is GuildMember {
	return "voice" in member;
}

/** Take the main bot to a channel. Throws {@link VoiceUnavailable} when it could not be heard there. */
export function joinVoice(voiceChannel: VoiceChannel | VoiceBasedChannel): VoiceHandle {
	if (!voiceReady()) throw new VoiceUnavailable();
	return joinVoiceNative(voiceChannel);
}

export function getBotVoiceChannel(
	guild: Guild,
	client: CustomClient,
): VoiceChannel | undefined {
	const helper = scopedHelper(guild.id);
	if (helper) {
		const channel = guild.channels.cache.get(helper.channelId);
		if (channel?.isVoiceBased()) return channel as VoiceChannel;
	}
	// On its way to a channel counts as being there, as in needsHelper
	const seat = getNativeConnection(guild.id);
	const seated = seat && guild.channels.cache.get(seat.channelId);
	if (seated?.isVoiceBased()) return seated as VoiceChannel;
	return guild.channels.cache.find((channel): channel is VoiceChannel => {
		return !!(
			channel.isVoiceBased() &&
			client.user &&
			channel.members.has(client.user.id)
		);
	});
}

export function isVideo(link: string) {
	return isYouTubeVideo(link);
}

export function isPlaylist(link: string) {
	return isYouTubePlaylist(link);
}

// https://stackoverflow.com/questions/3733227/javascript-seconds-to-minutes-and-seconds
export function timeFormat(duration: string | number) {
	const dur =
		typeof duration === "number" ? duration : Number.parseInt(duration);
	// Hours, minutes and seconds
	// ~~ = Math.floor for positive numbers with better performance
	const hrs = ~~(dur / 3600);
	const mins = ~~((dur % 3600) / 60);
	const secs = ~~dur % 60;

	// Output like "1:01" or "4:03:59" or "123:03:59"
	let result = "";

	if (hrs > 0) {
		result += `${hrs}:${mins < 10 ? "0" : ""}`;
	}

	result += `${mins}:${secs < 10 ? "0" : ""}`;
	result += `${secs}`;

	return result;
}

export interface TransformableResource {
	details: {
		durationInSec: number;
	};
	title: string;
	url: string;
}

export function songToString(
	d: TransformableResource,
	i?: number,
	currentPos?: number,
) {
	return `${i ? `\`${i}.\` ` : ""}${d.title}(${d.url})${
		currentPos === undefined ? " " : `\n\`${timeFormat(currentPos)}\`/`
	}\`${timeFormat(d.details.durationInSec)}\``;
}
