import {
    AudioPlayerStatus,
    createAudioResource,
    entersState,
    getVoiceConnection,
    joinVoiceChannel,
    StreamType,
    VoiceConnectionDisconnectReason,
    VoiceConnectionStatus,
    type CreateAudioPlayerOptions,
    type DiscordGatewayAdapterCreator,
    type VoiceConnection,
} from "@discordjs/voice";
import { Quality } from "@distube/ytdl-core";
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
import type { Readable } from "node:stream";
import {
	getYouTubeVideoId,
	getYouTubeVideoInfo,
	getYtdl,
	isYouTubePlaylist,
	isYouTubeVideo,
	type YouTubeVideoInfo,
} from "../youtube";
import { CustomAudioPlayer, type CustomClient, type Resource } from "../custom";
import { Language } from "../interaction";
import { logger } from "../log/logger";
import { event } from "../server/event";
import { serverLocked } from "../serverSetting";
import { readSetting } from "../setting";
import { getSegments, SegmentCategory, sendSkipMessage } from "./segment";
import {
	clipAudio,
	createYtDlpStream,
	decodeToPcm,
	openCacheStream,
	peekWebm,
} from "./stream";
import { VolumeOpusStream, type VolumeControl } from "./volume";
import {
	OpusStream,
	replayWindowPackets,
	streamWindowPackets,
} from "./opusStream";
import { WebmOpusDemuxer } from "./webm";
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
	nativeVoiceActive,
	type NativeConnection,
} from "./native";
import { nativeFetchReady } from "./nativeFetch";
import { helperHasLeft, helperPlayers } from "../fleet/players";
import { scopedChannel, withoutVoiceScope } from "../fleet/scope";
import { seatLost } from "./seatLoss";
import { TooLargeToCacheError, markUsed } from "./cache";

const log = logger("player");

const setting = readSetting();

/**
 * Either backend's handle on a voice channel.
 *
 * Commands mostly only ask "is the bot in voice?" and "leave", which both
 * paths answer identically, so they do not need to know which one is running.
 */
export type VoiceHandle = VoiceConnection | NativeConnection;

export function disconnectConnection(connection: VoiceHandle) {
	connection.disconnect();
	connection.destroy();
}

/**
 * How many 20 ms frames in a row a song may have nothing for before
 * @discordjs/voice ends it. Its own 5 skip a song whose download pauses for a
 * tenth of a second; this waits a little longer than the reader of a growing
 * file does (30 s), which ends the song itself.
 */
const MAX_MISSED_FRAMES = 1_600;

function createAudioPlayer(
	guildId: string,
	channel: Channel | null,
	createOpts?: CreateAudioPlayerOptions,
	queueId = 1,
	helper: CustomAudioPlayer["helper"] = null,
) {
	//create a player and initialize it if there isn't one
	const player = new CustomAudioPlayer(
		guildId,
		channel,
		{ ...createOpts, behaviors: { maxMissedFrames: MAX_MISSED_FRAMES, ...createOpts?.behaviors } },
		queueId,
		helper,
	);

	// Nothing arms a leave timer here any more: lib/voice/leave.ts sweeps every
	// player and decides from the state it finds. See leavePlan.ts for why.

	// will be triggered when player unpaused
	player.on(AudioPlayerStatus.Playing, () => {
		if (!player.nowPlaying) return;
		player.isPlaying = true;
	});
	//continue to play song after ending one
	player.on(AudioPlayerStatus.Idle, () => advance(player));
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
	if (!player.upNext && player.nowPlaying) await topUpRadio(player);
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
	try {
		const nextUrl = next?.url;
		if (!nextUrl) {
			log.debug("Nothing left to play", { guild: player.guildId });
			return player.endPlayback();
		}
		const resource = await player.load(next);
		if (!resource) {
			log.error(`Could not load ${nextUrl}; moving on`, { guild: player.guildId });
			tellLoadFailed(player, nextUrl, next.title);
			// Moved on from, as a skip would, rather than leaving the queue stuck
			player.endPlayback();
			if (player.upNext) player.wait = { from: Date.now(), after: "skip" };
			return;
		}
		if (next.resumed) resource.resumed = true;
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
		if (next) tellLoadFailed(player, next.url, next.title);
		player.endPlayback();
		if (player.upNext) player.wait = { from: Date.now(), after: "skip" };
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
 * others. Only the sidecar can play two things at once, so this is null
 * without it, when the bot already has as many queues as it may, and when it
 * is a helper that has left.
 */
export function createQueue(
	main: CustomAudioPlayer,
	channel: Channel | null,
	{ volume, gapMs, loop }: QueueOptions = {},
	/** The number to give it, when it is free; the lowest free one otherwise. */
	number?: number,
) {
	if (!nativeVoiceActive() || helperHasLeft(main)) return null;
	const { guildId } = main;
	return addQueue(main.voiceKey, number, (n) => {
		const player = createAudioPlayer(guildId, channel, {}, n, main.helper);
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
	 * queue 1 when null or left out. A queue past the first is only made with
	 * the sidecar, which is the only backend that can play two at once.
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
		first = createAudioPlayer(guildId, channel, {}, 1, helper?.helper);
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
		helperPlayers.get(helper.key)?.resetAll();
		return helperPlayers.delete(helper.key);
	}
	// Called by someone in a channel the main bot is not in (a helper's, which
	// may have just left): the main bot's player is not theirs to reset.
	const scoped = scopedChannel(guildId);
	const mainChannel = client.guilds.cache.get(guildId)?.members.me?.voice.channelId;
	if (scoped && mainChannel && mainChannel !== scoped) return false;
	if (client.player.has(guildId)) {
		// reset player to the init status
		client.player.get(guildId)?.resetAll();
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
 * another channel of this server, and no helper is in theirs yet.
 */
export function needsHelper(guild: Guild, channelId: string): boolean {
	const mainChannel = guild.members.me?.voice.channelId;
	if (!mainChannel || mainChannel === channelId) return false;
	if (!getNativeConnection(guild.id) && !getVoiceConnection(guild.id)) return false;
	return !helperConnectionIn(guild.id, channelId);
}

export function getConnection(guildId: string | null): VoiceHandle | undefined {
	if (!guildId) return;
	const helper = scopedHelper(guildId);
	if (helper) return helper;
	// Checked first so a guild joined natively is not reported as absent just
	// because @discordjs/voice has never heard of it.
	return getNativeConnection(guildId) ?? getVoiceConnection(guildId);
}

export interface Stream {
	stream: Readable;
	type: StreamType;
}

export async function createStream(
	url: string,
	seek?: number,
	skipCache = false,
): Promise<Stream> {
	if (setting.USE_YOUTUBE_DL) {
		const stream = await createYtDlpStream(url, skipCache);
		if (seek && seek > 0) {
			const { copied } = clipAudio(stream, seek);
			return {
				stream: copied,
				type: StreamType.Arbitrary,
			};
		}
		// const stream = ytdl(url, { filter: 'audioonly', quality: 'highestaudio', begin: seek, agent })
		return { stream, type: StreamType.Arbitrary };
	}
	const source = getYtdl().download(url, {
		filter: { hasAudio: true, hasVideo: false },
		quality: Quality.HighestAudio,
	});
	// v5 only seeks SABR formats (startTimeMs throws on any format with a
	// URL), so seek through ffmpeg as the yt-dlp path does
	if (seek && seek > 0) {
		return { stream: clipAudio(source, seek).copied, type: StreamType.Arbitrary };
	}
	return { stream: source, type: StreamType.Arbitrary };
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
 * The metadata half of a resource, for playback that happens elsewhere.
 *
 * The sidecar reads the cache file itself, so there is no stream to build, no
 * demuxer to run and no buffer to hold here — only the track's details, the
 * segments, and the cache id it should be asked to play. What this does do is
 * make sure the file exists first, unless caching is off or the track is over
 * `DIRECT_STREAM_OVER_MB`: then the sidecar downloads the track itself, and
 * nothing touches the cache.
 */
async function createNativeResource(
	url: string,
	detail: YouTubeVideoInfo["video_details"],
	seek?: number,
	skipCache = false,
): Promise<Resource | null> {
	const id = getYouTubeVideoId(url);
	if (!id) return null;
	if (!nativeNoCache()) {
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
		startFrom: (seek ?? 0) * 1000,
	};
}

export async function createResource(
	url: string,
	seek?: number,
	skipCache = false,
): Promise<Resource | null> {
	const detail = (await getVideoInfo(url))?.video_details;
	if (!detail || (detail.id && setting.BANNED_IDS.includes(detail.id)))
		return null;
	if (nativeVoiceActive()) return createNativeResource(url, detail, seek, skipCache);
	// WebM/Opus goes through our own demuxer, which skips ffmpeg entirely: the
	// packets in the container are already the 20ms Opus frames Discord wants.
	// Anything else (rare, but yt-dlp does occasionally hand back AAC) keeps
	// the ffmpeg decode path.
	const id = getYouTubeVideoId(url);
	// Seek is applied per branch below, so the source is always unclipped here
	const raw = await createStream(url, undefined, skipCache);
	const { isWebm, stream } = await peekWebm(raw.stream);

	let volume: VolumeControl & Readable;
	if (isWebm) {
		const demuxer = new WebmOpusDemuxer();
		stream.pipe(demuxer);
		const opus = new OpusStream(demuxer, {
			playedWindow: replayWindowPackets(setting.MAX_REPLAY_BUFFER_IN_SEC),
			aheadWindow: streamWindowPackets(setting.MAX_STREAM_BUFFER_IN_MB),
			// follow=true so a livestream keeps reading as the file grows
			openCache: id ? () => openCacheStream(id, true) : undefined,
		});
		// Seeking is an anchor move, so no second ffmpeg pass and no re-read
		if (seek && seek > 0) opus.relocate(seek * 1000);
		volume = opus;
	} else {
		log.info(`${url} is not WebM; decoding it with ffmpeg`);
		const seeked =
			seek && seek > 0 ? clipAudio(stream, seek).copied : stream;
		const { stream: pcm, kill } = decodeToPcm(seeked);
		// Gain is applied by our own encoder instead of inlineVolume so that a
		// volume change is not stuck behind the buffered, already-scaled audio
		// of the built-in pipeline
		volume = new VolumeOpusStream(pcm, { onClose: kill });
	}

	const res = createAudioResource(volume, {
		inputType: StreamType.Opus,
		inlineVolume: false,
	});
	const segments = await getSegments(getYouTubeVideoId(url) ?? "", [
		SegmentCategory.MusicOffTopic,
	]);
	if (!detail.channel || !detail.title) {
		throw new Error(
			"Resource could not be created due to channel and title missing",
		);
	}
	return {
		resource: res,
		volume,
		stream: raw,
		channel: detail.channel,
		title: detail.title,
		details: detail,
		segments,
		url,
		startFrom: (seek ?? 0) * 1000,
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
		return joinVoice(interaction.member.voice.channel, interaction.guild);
	}
	return connection;
}

export function isGuildMember(
	member: GuildMember | APIInteractionGuildMember,
): member is GuildMember {
	return "voice" in member;
}

export function joinVoice(
	voiceChannel: VoiceChannel | VoiceBasedChannel,
	guild: Guild,
	record = true,
): VoiceHandle {
	if (nativeVoiceActive()) return joinVoiceNative(voiceChannel);
	const connection = joinVoiceChannel({
		channelId: voiceChannel.id,
		guildId: voiceChannel.guildId,
		adapterCreator:
			guild.voiceAdapterCreator as DiscordGatewayAdapterCreator,
		selfDeaf: false,
		selfMute: false,
	});
	connection.once(VoiceConnectionStatus.Ready, () => log.info("Joined voice", { guild: guild.id }));
	connection.on(VoiceConnectionStatus.Disconnected, async (_, lost) => {
		try {
			await Promise.race([
				entersState(
					connection,
					VoiceConnectionStatus.Signalling,
					5_000,
				),
				entersState(
					connection,
					VoiceConnectionStatus.Connecting,
					5_000,
				),
			]);
			// Seems to be reconnecting to a new channel - ignore disconnect
		} catch {
			// Closed by the bot itself meanwhile, such as by /disconnect
			if (connection.state.status === VoiceConnectionStatus.Destroyed) return;
			// Seems to be a real disconnect which SHOULDN'T be recovered from
			try {
				connection.destroy();
			} catch {
				log.warn("Could not close a dropped voice connection", { guild: guild.id });
			}
			// 4014 is how Discord closes the socket of a bot someone disconnected
			const kicked = lost.reason === VoiceConnectionDisconnectReason.WebSocketClose && lost.closeCode === 4014;
			const channelId = connection.joinConfig.channelId ?? voiceChannel.id;
			seatLost({ guildId: guild.id, channelId, cause: kicked ? "disconnect" : "connection", main: true });
		}
	});
	if (record) {
		log.info("Recording started", { guild: guild.id });
		// startRecord(interaction)
	}
	return connection;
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
