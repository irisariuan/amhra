import type { VoiceBasedChannel } from "discord.js";
import type { CustomAudioPlayer, CustomClient } from "../custom";
import { logger } from "../log/logger";
import { readSetting } from "../setting";
import { cachedVideoDetails, cachedVideoTitle, getYouTubeVideoId } from "../youtube";
import { isCached, oversizedBytes, streamsDirect } from "./cache";
import { nativeFetchBin } from "./nativeFetch";
import { planArm } from "./nativePlan";
import { mayArm } from "../songBan";
import { knownRefused } from "../aiReview";
import { limitHit } from "../playLimit";
import { mayArmModerated } from "../moderation";
import { gapBefore } from "./queuePlan";
import { dropExtraQueues, extraQueues, findQueue } from "./queues";
import { seatLost } from "./seatLoss";
import { JoinRefused, runningFleet, type HelperSeat } from "../fleet/fleet";
import { helperGone, helperPlayers } from "../fleet/players";
import { guildListens } from "./voiceSetting";
import {
	joinVoiceViaSidecar,
	LeftVoiceError,
	normalizesVolume,
	runningSidecar,
	sidecar,
	sidecarBin,
	type SidecarCommand,
	type SidecarEvent,
} from "./sidecar";

const log = logger("voice");

/**
 * Playback, which runs through the Rust sidecar.
 *
 * Everything user-facing stays here: the queue, the segment timers, the
 * messages. What moves out is the part with a deadline — the voice socket, the
 * encryption and the 20ms tick — so a busy event loop can no longer stutter
 * audio. No audio crosses back; the sidecar reads the same cache files this
 * process downloads into, and reports where it is about once a second.
 *
 * With `NATIVE_NO_CACHE` on, there are no cache files either: the sidecar
 * downloads each track itself, straight into the reader that plays it, and
 * frees it once the track is done. Nothing here downloads at all then.
 *
 * Without the Rust programs the bot cannot play or listen at all; it says so in
 * the log, to whoever asks for music, and on the dashboard: {@link voiceProblem}.
 */

/**
 * Whether the sidecar streams tracks itself instead of playing them from the
 * cache.
 */
export function nativeNoCache() {
	return readSetting().NATIVE_NO_CACHE === true;
}

/** What keeps the bot from playing: a Rust program that is not there, or a sidecar that does not start. */
export type VoiceProblem = "missing" | "failing";

/**
 * What is wrong with the Rust programs, or null when the bot can play.
 *
 * Normally both binaries are required, not just the sidecar: it plays from the
 * cache, and without the fetcher there would be nothing in it to play. With
 * caching off the sidecar fetches for itself, and it alone is enough.
 */
export function voiceProblem(): VoiceProblem | null {
	if (!sidecarBin.available() || !(nativeNoCache() || nativeFetchBin.available())) return "missing";
	return runningSidecar()?.failing ? "failing" : null;
}

/** Whether the bot can play in voice right now. */
export function voiceReady() {
	return voiceProblem() === null;
}

/** The Rust programs the bot needs that are not there, by where they should be. */
export function missingVoicePrograms(): string[] {
	return [sidecarBin, ...(nativeNoCache() ? [] : [nativeFetchBin])]
		.filter((binary) => !binary.available())
		.map((binary) => binary.path());
}

/**
 * How long a voice socket closed under the bot may wait for the credentials of
 * a move before the session is given up. A moderator dragging the bot closes
 * its socket (4014) around the same moment the gateway hands out the new
 * channel's token, in no fixed order.
 */
const MOVE_GRACE_MS = 5_000;

/** The sidecar's reason for a 4014 close: moved or kicked, not yet known which. */
const MOVED_OR_KICKED = "disconnected from the channel";

/**
 * A helper's connection is named `<guild>/<helper>`, the main bot's by the
 * guild alone, so one server can hold one of each per helper.
 */
export function helperKey(guildId: string, botId: string) {
	return `${guildId}/${botId}`;
}

/** The connection name of a server's main bot, or of the helper given. */
export function keyOf({ guildId, helperId }: { guildId: string; helperId?: string }) {
	return helperId ? helperKey(guildId, helperId) : guildId;
}

/** The server a connection's name belongs to. */
export function guildOfKey(key: string) {
	return key.split("/")[0] as string;
}

/** The helper a connection's name belongs to, or null for the main bot. */
export function helperOfKey(key: string): string | null {
	return key.split("/")[1] ?? null;
}

/**
 * A bot's seat in a voice channel: its own, or a helper's.
 *
 * The sidecar's worker thread is the connection itself; this is what the
 * commands ask whether the bot is in voice, and tell to leave.
 */
export class NativeConnection {
	readonly guildId: string;
	/** Its name in the connection map: see {@link helperKey}. */
	readonly key: string;
	/** Set when a helper holds this channel rather than the main bot. */
	readonly helper: HelperSeat | null;
	/** Follows the bot when someone else moves it to another channel. */
	channelId: string;
	/**
	 * Resolves once the sidecar has been told to connect.
	 *
	 * Not once the voice handshake finishes: the sidecar registers the guild
	 * the moment it sees `connect` and its worker holds anything sent after
	 * that until audio can flow. What it will not accept is a command for a
	 * guild it has never heard of, and `connect` waits on a gateway round trip
	 * that a cached track can easily beat.
	 */
	readonly connected: Promise<void>;
	/** Give up the bot's seat in the channel, which the sidecar cannot do. */
	private readonly leaveGateway: () => void;
	/** Set once the gateway reports the bot was disconnected by someone else. */
	removed = false;
	/** A lost socket waiting to see whether a move follows it. */
	private pendingDrop: { timer: ReturnType<typeof setTimeout>; run: () => void } | null = null;

	constructor(
		guildId: string,
		channelId: string,
		connected: Promise<void>,
		leaveGateway: () => void,
		helper: HelperSeat | null = null,
	) {
		this.guildId = guildId;
		this.helper = helper;
		this.key = helper ? helperKey(guildId, helper.botId) : guildId;
		this.channelId = channelId;
		this.connected = connected;
		this.leaveGateway = leaveGateway;
	}

	disconnect() {
		const registered = connections.get(this.key) === this;
		if (!registered) {
			// A newer connection owns this guild. Sending `disconnect` for it
			// would tear down a session someone is listening to, on behalf of
			// one that is already gone.
			return false;
		}
		connections.delete(this.key);
		if (this.helper) {
			// The fleet tells the helper's sidecar and gives up its seat. The
			// helper's player goes with it: nothing else could reach it.
			this.leaveGateway();
			dropHelperPlayer(this.key);
			return true;
		}
		dropExtraQueues(this.guildId, { send: false });
		sidecar().send({ type: "disconnect", guildId: this.guildId });
		// Closing the voice socket alone leaves the bot sitting in the channel:
		// the gateway still has it there until it is told otherwise.
		this.leaveGateway();
		return true;
	}

	/**
	 * The voice socket is gone for good. The sidecar still holds the guild's
	 * audio thread, which a later join would otherwise pick back up, so it is
	 * told to let go; its answer ("asked to leave") is ignored by the handler.
	 */
	dropped() {
		this.cancelPendingDrop();
		if (connections.get(this.key) !== this) return;
		connections.delete(this.key);
		if (this.helper) {
			this.leaveGateway();
			dropHelperPlayer(this.key);
			return;
		}
		dropExtraQueues(this.guildId, { send: false });
		sidecar().send({ type: "disconnect", guildId: this.guildId });
		this.leaveGateway();
	}

	/**
	 * The voice socket closed under the bot. A move closes it too, so unless
	 * the bot is known to have been disconnected, give the new channel's
	 * credentials a moment to arrive before giving the session up.
	 */
	lost(drop: () => void) {
		if (this.removed) return drop();
		if (this.pendingDrop) return;
		const timer = setTimeout(() => {
			this.pendingDrop = null;
			drop();
		}, MOVE_GRACE_MS);
		this.pendingDrop = { timer, run: drop };
	}

	/** New credentials went to the sidecar, so a lost socket was a move. */
	reconnected() {
		this.cancelPendingDrop();
	}

	/** Someone disconnected the bot. A socket already lost is dropped now. */
	removedByGateway() {
		this.removed = true;
		const pending = this.pendingDrop;
		if (!pending) return;
		this.cancelPendingDrop();
		pending.run();
	}

	private cancelPendingDrop() {
		if (!this.pendingDrop) return;
		clearTimeout(this.pendingDrop.timer);
		this.pendingDrop = null;
	}

	/** The same as {@link disconnect}, for a seat that may be given up already. */
	destroy() {
		if (connections.get(this.key) === this) this.disconnect();
	}
}

const connections = new Map<string, NativeConnection>();

/**
 * A helper is out of its channel: forget its player, silencing its timers, its
 * other queues and what was scheduled on it. Returns the player, if there was one.
 */
function dropHelperPlayer(key: string) {
	dropExtraQueues(key, { send: false });
	helperGone(key);
	const player = helperPlayers.get(key);
	if (!player) return null;
	helperPlayers.delete(key);
	player.closed = true;
	forgetPlayer(player);
	return player;
}

/** A player whose bot is out of voice: nothing it was playing goes on. */
function forgetPlayer(player: CustomAudioPlayer | undefined) {
	player?.clearSongTimeouts();
	player?.reset();
}

/** The voice channel a queue plays in; null if not known. */
export function voiceChannelOf(player: Pick<CustomAudioPlayer, "guildId" | "voiceKey">): string | null {
	return connections.get(player.voiceKey)?.channelId ?? null;
}

/** The main bot's connection in a server. */
export function getNativeConnection(guildId: string) {
	return connections.get(guildId);
}

/** The helper seated in this channel, if one is. */
export function helperConnectionIn(guildId: string, channelId: string): NativeConnection | undefined {
	for (const connection of connections.values()) {
		if (connection.helper && connection.guildId === guildId && connection.channelId === channelId) {
			return connection;
		}
	}
	return undefined;
}

/** Every helper connection, for the sweeps and the dashboard. */
export function helperConnections(): NativeConnection[] {
	return [...connections.values()].filter((connection) => connection.helper);
}

/** A helper's connection by its name. */
export function connectionByKey(key: string) {
	return connections.get(key);
}

/** Helper joins in flight, per guild and channel, so concurrent callers share one. */
const helperJoins = new Map<string, Promise<NativeConnection>>();

/**
 * A helper is already on its way to this channel. Callers count that as a
 * free helper, and their join shares the one in flight.
 */
export function helperJoinPending(guildId: string, channelId: string) {
	return helperJoins.has(`${guildId}:${channelId}`);
}

/** The channels of a server a helper is on its way to. */
export function pendingHelperChannels(guildId: string): string[] {
	const prefix = `${guildId}:`;
	return [...helperJoins.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

/**
 * Seat a free helper in this channel and register its connection. Resolves
 * once the fleet has handed the helper's sidecar its credentials, so commands
 * sent from then on are taken. Rejects with the fleet's `JoinRefused`.
 */
export function joinHelperVoice(channel: VoiceBasedChannel): Promise<NativeConnection> {
	const existing = helperConnectionIn(channel.guild.id, channel.id);
	if (existing) return Promise.resolve(existing);
	const joinKey = `${channel.guild.id}:${channel.id}`;
	const inflight = helperJoins.get(joinKey);
	if (inflight) return inflight;
	const join = (async () => {
		const fleet = runningFleet();
		if (!fleet) throw new JoinRefused("notRunning");
		const listen = guildListens(channel.guild.id);
		const seat = await fleet.join(channel.guild.id, channel.id, listen);
		const guildId = channel.guild.id;
		// A `left` that came with the `joined` has already run: don't save a dead seat
		if (!fleet.isSeated(seat.botId, guildId)) throw new JoinRefused("botLost");
		// Listening was turned on or off while it joined, before its seat was known.
		if (guildListens(guildId) !== listen) {
			fleet.voice(seat.botId, { type: "setListen", guildId, listen: !listen });
		}
		const connection = new NativeConnection(
			guildId,
			channel.id,
			Promise.resolve(),
			() => runningFleet()?.leave(seat.botId, guildId),
			seat,
		);
		connections.set(connection.key, connection);
		log.info(`Helper ${seat.botId} joined channel ${channel.id}`, { guild: guildId });
		return connection;
	})().finally(() => helperJoins.delete(joinKey));
	helperJoins.set(joinKey, join);
	return join;
}

/**
 * Join a voice channel through the sidecar.
 *
 * Returns synchronously, like `joinVoice` does, because the callers reply to an
 * interaction straight after. The gateway handshake continues in the
 * background; commands sent before it lands are queued per guild by the
 * sidecar, so nothing is lost by not waiting.
 */
export function joinVoiceNative(channel: VoiceBasedChannel) {
	const guildId = channel.guild.id;
	const existing = connections.get(guildId);
	if (existing && existing.channelId === channel.id) return existing;
	// The programs were built a moment ago, and the start-up check has not looked again yet
	if (!boundClient && channel.client) bindNativeVoice(channel.client as CustomClient);

	const owns = () => connections.get(guildId) === connection;
	const join = joinVoiceViaSidecar(
		channel,
		false,
		() => {
			// discord.js tells the adapter it is finished with the guild. Only
			// the connection that still owns it may act on that; a stale one
			// would be disconnecting whoever replaced it.
			if (owns()) connection.disconnect();
		},
		{
			onMoved: (movedTo) => {
				if (!owns()) return;
				log.info(`Moved to channel ${movedTo}`, { guild: guildId });
				seatLost({ guildId, channelId: connection.channelId, cause: "move", main: true });
				connection.channelId = movedTo;
			},
			onRemoved: () => {
				if (owns()) connection.removedByGateway();
			},
			onReconnect: () => {
				if (owns()) connection.reconnected();
			},
		},
	);
	const connected = join.connected.catch((error: Error) => {
		if (!(error instanceof LeftVoiceError)) {
			log.error("Could not join voice", { guild: guildId, error });
		}
		// Leaving a connection registered that never came up would make every
		// later command believe the bot is in the channel.
		if (connections.get(guildId) === connection) {
			connections.delete(guildId);
			seatLost({ guildId, channelId: connection.channelId, cause: "connection", main: true });
			// Nor is anything heard of what was asked for meanwhile
			forgetPlayer(boundClient?.player.get(guildId));
		}
		throw error;
	});
	// Nothing else awaits this, and a rejection with no handler would take the
	// process down; the commands gated on it handle their own failure.
	connected.catch(() => {});

	const connection = new NativeConnection(guildId, channel.id, connected, join.leave);
	connections.set(guildId, connection);
	return connection;
}

/**
 * Send a command once the guild's `connect` has gone out.
 *
 * On an established connection the promise is already settled, so this costs a
 * microtask and preserves the order the commands were issued in.
 */
function send(key: string, command: SidecarCommand) {
	const connection = connections.get(key);
	if (!connection) {
		// With no connection the sidecar would answer most of these with "not
		// connected to a voice channel", which is noise rather than news.
		//
		// "Stop" is the exception, because the two sides can disagree about a
		// guild: a join that failed here after the sidecar had already
		// registered it leaves audio playing that this map knows nothing
		// about. Dropping the one command that ends it is how a guild is left
		// playing with nothing able to stop it, and the worst answer it can
		// draw is that there was nothing to stop.
		if (command.type === "stop") route(key, command);
		return;
	}
	connection.connected.then(
		() => route(key, command),
		() => {},
	);
}

/** The main bot's commands go to its sidecar, a helper's through the fleet. */
function route(key: string, command: SidecarCommand) {
	const botId = helperOfKey(key);
	if (botId) runningFleet()?.voice(botId, command);
	else sidecar().send(command);
}

/**
 * Every queue a guild has is a full player in the sidecar, named by its
 * number: "1" is the one `/play` fills, the rest are mixed in over it. A
 * `null` queue means all of them at once.
 */
type QueueName = string;

/**
 * Whether the sidecar should stream `trackId` itself rather than read it from
 * the cache: always with caching off, otherwise only for a livestream or a
 * track too large to cache.
 *
 * A track found too large is streamed for as long as it has no cache file,
 * whatever the limit is now: if the limit was raised between the fetch that
 * refused it and this play, there is still nothing on disk to read.
 */
export function streamTrack(trackId: string, live = false) {
	return (
		nativeNoCache() ||
		live ||
		streamsDirect(trackId) ||
		(oversizedBytes(trackId) !== null && !isCached(trackId))
	);
}

/** Start a track on a queue. Its own pause ends with it; other queues' do not. */
export function nativePlay(key: string, queueId: QueueName, trackId: string, startMs = 0, live = false) {
	send(key, {
		type: "play",
		guildId: guildOfKey(key),
		queueId,
		trackId,
		startMs: Math.max(0, Math.round(startMs)),
		stream: streamTrack(trackId, live),
	});
}

export function nativeSkip(key: string, queueId: QueueName) {
	send(key, { type: "skip", guildId: guildOfKey(key), queueId });
}

/** Silence a queue's track, or every queue's. Each reports its track finished. */
export function nativeStop(key: string, queueId: QueueName | null) {
	send(key, { type: "stop", guildId: guildOfKey(key), queueId });
}

export function nativePause(key: string, queueId: QueueName | null) {
	send(key, { type: "pause", guildId: guildOfKey(key), queueId });
}

export function nativeResume(key: string, queueId: QueueName | null) {
	send(key, { type: "resume", guildId: guildOfKey(key), queueId });
}

/** `trackId` is the track the seek is for: the sidecar ignores it if another is playing by then. */
export function nativeSeek(key: string, queueId: QueueName, positionMs: number, trackId: string | null) {
	send(key, {
		type: "seek",
		guildId: guildOfKey(key),
		queueId,
		positionMs: Math.max(0, Math.round(positionMs)),
		trackId,
	});
}

/**
 * The level of the whole guild's sound, every queue together. While it is
 * being dragged, the sound follows closely; otherwise it glides there.
 */
export function nativeSetVolume(key: string, gain: number, dragging = false) {
	send(key, { type: "setVolume", guildId: guildOfKey(key), gain, dragging });
}

/** One queue's level, under the guild's. */
export function nativeSetQueueVolume(key: string, queueId: QueueName, gain: number, dragging = false) {
	send(key, { type: "setQueueVolume", guildId: guildOfKey(key), queueId, gain, dragging });
}

/** One queue's playback speed, 0 to 10, pitch kept. 0 holds it silent. */
export function nativeSetSpeed(key: string, queueId: QueueName, speed: number) {
	send(key, { type: "setSpeed", guildId: guildOfKey(key), queueId, speed });
}

/** Fade a queue out and drop it. Nothing it was playing is reported finished. */
export function nativeRemoveQueue(key: string, queueId: QueueName) {
	send(key, { type: "removeQueue", guildId: guildOfKey(key), queueId });
}

export function nativeSetFades(
	key: string,
	queueId: QueueName | null,
	crossfadeMs: number,
	skipFadeMs: number,
) {
	send(key, { type: "setFades", guildId: guildOfKey(key), queueId, crossfadeMs, skipFadeMs });
}

/** Tell one bot's sidecar whether its guild levels the loudness of songs. */
export function nativePushNormalize(key: string) {
	const guildId = guildOfKey(key);
	send(key, { type: "setNormalize", guildId, normalize: normalizesVolume(guildId) });
}

/**
 * Apply a saved change to loudness levelling to what is playing now, for the
 * main bot and helpers alike: in one guild, or in all of them.
 */
export function syncNormalize(guildId?: string) {
	for (const key of connections.keys()) {
		if (!guildId || guildOfKey(key) === guildId) nativePushNormalize(key);
	}
}

/** The cache id for a URL, but only when the whole track is already on disk. */
export function cachedTrackId(url: string) {
	const id = getYouTubeVideoId(url);
	if (!id) return null;
	return isCached(id) ? id : null;
}

/**
 * The id to arm for a URL, or null when it is not ready to be armed.
 *
 * From the cache, only a track that is already fully downloaded. A partial
 * file would play and then starve at the seam, which is worse than the small
 * gap of arming nothing — and the queue's own prefetch is what fills the cache.
 * Streaming, arming is what starts the download, which lands long before the
 * seam it is for. That includes a track too large to cache, once its size is
 * known. Never a livestream: armed early, it would start as far behind.
 */
function armableTrackId(url: string) {
	const id = getYouTubeVideoId(url);
	if (cachedVideoDetails(url)?.live) return null;
	if (nativeNoCache()) return id;
	if (id && streamsDirect(id)) return id;
	return cachedTrackId(url);
}

/**
 * Tell the sidecar what follows, so the seam between two tracks can be
 * prepared before it arrives.
 *
 * Called after each track starts and again on every position report, so a song
 * queued mid-track, or one whose download finishes mid-track, still gets armed
 * in time.
 */
export function armNext(player: CustomAudioPlayer) {
	const playback = player.nativePlayback;
	if (!player.isPlaying) return;
	const next = player.upNext;
	// A track resuming from a position cannot be armed: the sidecar would
	// promote it from the top at the seam, then be told to seek a moment later.
	// Left unarmed, it starts with an ordinary `play` at the right place.
	// Nor can one with a gap before it: the sidecar runs straight on into
	// whatever is armed, and the gap is this side's to wait out.
	// Nor can a banned one: the sidecar would start it before playResource
	// had the chance to pass it over.
	const armable =
		next && !next.seek && !gapBefore("song", player.gapMs, next) &&
		mayArm(player.guildId, next.url) &&
		!knownRefused(player.guildId, next.url) &&
		!limitHit(
			{ guildId: player.guildId, channelId: voiceChannelOf(player) },
			{ videoId: getYouTubeVideoId(next.url), title: cachedVideoTitle(next.url) ?? "" },
		) &&
		mayArmModerated(player.guildId, next.url);
	const plan = planArm(armable ? armableTrackId(next.url) : null, playback.armed);
	const guildId = player.guildId;
	const key = player.voiceKey;

	switch (plan.action) {
		case "arm":
			playback.armed = plan.trackId;
			send(key, {
				type: "setNext",
				guildId,
				queueId: player.sidecarQueue,
				trackId: plan.trackId,
				stream: streamTrack(plan.trackId),
			});
			break;
		case "clear":
			playback.armed = null;
			send(key, { type: "clearNext", guildId, queueId: player.sidecarQueue });
			break;
		case "none":
			break;
	}
}

let boundClient: CustomClient | null = null;

/**
 * Route the sidecar's reports into the players.
 *
 * Idempotent, and safe to call before anything is playing: the point is that
 * the very first `finished` has somewhere to land.
 */
export function bindNativeVoice(client: CustomClient) {
	if (boundClient === client) return;
	boundClient = client;
	const bus = sidecar();

	/** The player behind one of the sidecar's queues, by its number. */
	const playerFor = (guildId: string, queueId: string) =>
		(queueId === "1" ? client.player.get(guildId) : findQueue(guildId, Number(queueId))) ?? null;

	bus.on("ready", (payload: { guildId: string; daveVersion: number }) => {
		log.info("Joined voice", { guild: payload.guildId });
	});

	bus.on("started", (payload: { guildId: string; queueId: string; trackId: string }) => {
		log.debug(`Sidecar started ${payload.trackId} on queue ${payload.queueId}`, { guild: payload.guildId });
	});

	bus.on("position", (payload: PositionReport & { guildId: string; queueId: string }) => {
		onPosition(playerFor(payload.guildId, payload.queueId), payload);
	});

	bus.on("finished", (payload: { guildId: string; queueId: string; trackId: string }) => {
		onFinished(playerFor(payload.guildId, payload.queueId), payload.trackId);
	});

	bus.on("starved", (payload: { guildId: string; queueId: string; trackId: string }) => {
		log.warn(`Playback stalled: ${payload.trackId} is still downloading`, { guild: payload.guildId });
		onStarved(playerFor(payload.guildId, payload.queueId), payload.trackId);
	});

	bus.on("disconnected", (payload: { guildId: string; reason: string }) => {
		// The answer to our own `disconnect`, which already cleaned up here. By
		// the time it lands the guild may have been joined again, and acting on
		// it would tear the new connection down.
		if (payload.reason === "asked to leave") return;
		const connection = connections.get(payload.guildId);
		const drop = () => {
			// Rejoined while this waited: the guild is someone else's now.
			if (connection && connections.get(payload.guildId) !== connection) return;
			// The voice session dropped for good. Without this the bot would
			// stay seated in the channel, silent, with nothing left that could
			// make it leave.
			connection?.dropped();
			if (connection) {
				const { guildId, channelId, removed } = connection;
				seatLost({ guildId, channelId, cause: removed ? "disconnect" : "connection", main: true });
			}
			const player = client.player.get(payload.guildId);
			if (!player) return;
			log.warn(`Lost the voice connection: ${payload.reason}`, { guild: payload.guildId });
			forgetPlayer(player);
		};
		// Being moved by a moderator closes the socket the same way being
		// kicked does. Leaving here would pull the bot out of the channel it
		// was just moved into, so the connection waits to see which it was.
		if (connection && payload.reason === MOVED_OR_KICKED) connection.lost(drop);
		else drop();
	});
}

interface PositionReport {
	trackId: string;
	positionMs: number;
	/** How far the track is fetched; null once all of it is there. */
	fetchedMs: number | null;
}

/** A queue reported where it is: re-anchor its clock and arm what follows. */
function onPosition(player: CustomAudioPlayer | null, { trackId, positionMs, fetchedMs }: PositionReport) {
	if (!player) return;
	player.nativePlayback.fetched = { trackId, ms: fetchedMs };
	player.reportPosition(positionMs);
	armNext(player);
}

/** A queue ran out of audio before its song's end. */
function onStarved(player: CustomAudioPlayer | null, trackId: string) {
	if (player?.nowPlaying?.videoId === trackId) player.starved();
}

/** A queue's track ended. The same for the main bot and every helper. */
function onFinished(player: CustomAudioPlayer | null, trackId: string) {
	if (!player) return;
	// The queue is moving on already
	if (player.loading) return;
	// A report for a track that is no longer the current one is stale — a
	// direct `play` replaces the active slot without finishing it — and
	// advancing on it would skip whatever just started.
	if (player.nowPlaying?.videoId && player.nowPlaying.videoId !== trackId) {
		return;
	}
	if (player.cutOff()) return player.playAgainFromHere();
	// An armed track is playing already: the sidecar promoted it on the
	// same tick the last one ended (or, with a crossfade, as the blend into it
	// began), which is what makes the seam seamless.
	// Captured here, before the advance below runs, because that advance
	// is asynchronous and a position report landing part-way through it
	// re-arms the new queue head over the top of this.
	player.nativePlayback.promote(Date.now());
	player.clearSongTimeouts();
	player.signalIdle();
}

/** Told when a helper leaves a channel on its own, with its player if it had one. */
export type HelperLeft = (
	seat: { guildId: string; channelId: string },
	reason: string,
	player: CustomAudioPlayer | null,
	/** Whether something was playing, paused or queued */
	hadMusic: boolean,
) => void;

/**
 * Route the fleet's reports into the helpers' players, the way
 * {@link bindNativeVoice} does for the main bot's sidecar. `onLeft` hears a
 * helper that left without being asked: moved (helpers stop rather than
 * follow), disconnected, or its process gone.
 */
export function bindHelperVoice(
	fleet: NonNullable<ReturnType<typeof runningFleet>>,
	onLeft: HelperLeft = () => {},
) {
	const playerFor = (key: string, queueId: string) =>
		(queueId === "1" ? helperPlayers.get(key) : findQueue(key, Number(queueId))) ?? null;

	fleet.on("voice", ({ botId, event }: { botId: string; event: SidecarEvent }) => {
		if (!("guildId" in event) || !event.guildId) return;
		const key = helperKey(event.guildId, botId);
		switch (event.type) {
			case "position":
				onPosition(playerFor(key, event.queueId), event);
				break;
			case "finished":
				onFinished(playerFor(key, event.queueId), event.trackId);
				break;
			case "starved":
				log.warn(`Playback stalled on helper ${botId}: ${event.trackId} is still downloading`, { guild: event.guildId });
				onStarved(playerFor(key, event.queueId), event.trackId);
				break;
			default:
				break;
		}
	});

	fleet.on("left", ({ botId, guildId, reason }: { botId: string; guildId: string; reason: string }) => {
		// Our own leave: the connection and player are already gone.
		if (reason === "asked") return;
		const key = helperKey(guildId, botId);
		const connection = connections.get(key);
		connections.delete(key);
		// Asked first: dropping the player clears it
		const had = helperPlayers.get(key);
		const hadMusic = [...(had ? [had] : []), ...extraQueues(key)].some(
			(queue) => queue.busy || queue.isPaused || queue.wait !== null || queue.queue.length > 0,
		);
		const player = dropHelperPlayer(key);
		if (player) log.info(`Helper ${botId} left voice: ${reason}`, { guild: guildId });
		if (connection) onLeft({ guildId, channelId: connection.channelId }, reason, player, hadMusic);
	});
}
