import { ChannelType, type VoiceBasedChannel } from "discord.js";
import type { CustomAudioPlayer, CustomClient } from "../custom";
import { JoinRefused, runningFleet } from "../fleet/fleet";
import { helperPlayers } from "../fleet/players";
import { withVoiceScope } from "../fleet/scope";
import { logger } from "../log/logger";
import {
	HELPER_RETRY_MS,
	keepsSeat,
	planSeats,
	RADIO_RETRY_MS,
	shouldQuietRadio,
	shouldStartRadio,
} from "./alwaysOnPlan";
import { alwaysOnSetting } from "./alwaysOnSetting";
import { getAudioPlayer, getConnection, joinVoice, playNext } from "./core";
import { clearRadioPicks, isRadioPick } from "./listenHistory";
import {
	helperConnectionIn,
	helperConnections,
	helperJoinPending,
	joinHelperVoice,
	type NativeConnection,
} from "./native";
import { extraQueues } from "./queues";
import { hasSchedule } from "./schedule";
import { topUpRadio } from "./suggest";
import { guildLanguage } from "./voiceCommands";

const log = logger("voice");

/**
 * 24/7 mode, live: reads each server's state on the leave sweep and acts on
 * what lib/voice/alwaysOnPlan.ts decides. Nothing here arms a timer of its own.
 */

interface GuildState {
	seen: string[] | null;
	/** Channels waiting for a bot */
	wanted: string[];
	/** The 24/7 channel the main bot last held: where it goes back to */
	home: string | null;
	/** A seat seen with no connection behind it on the last sweep */
	strandedIn: string | null;
	/** Channels we could not join, so the log says it once */
	warned: Set<string>;
	/** Channels no helper is sent to before a time, after one could not get in */
	retryAt: Map<string, number>;
}

const states = new Map<string, GuildState>();

function stateOf(guildId: string): GuildState {
	let state = states.get(guildId);
	if (!state) {
		state = { seen: null, wanted: [], home: null, strandedIn: null, warned: new Set(), retryAt: new Map() };
		states.set(guildId, state);
	}
	return state;
}

/** Each player's radio, as 24/7 mode starts it: under way, or not again before a time. */
const radios = new WeakMap<CustomAudioPlayer, { starting: boolean; retryAt: number }>();

function radioOf(player: CustomAudioPlayer) {
	let radio = radios.get(player);
	if (!radio) {
		radio = { starting: false, retryAt: 0 };
		radios.set(player, radio);
	}
	return radio;
}

/** Where the main bot sits in voice in a server, if anywhere. */
function seatOf(client: CustomClient, guildId: string) {
	return client.guilds.cache.get(guildId)?.members.me?.voice.channelId ?? null;
}

/** Whether the leave sweep must leave the main bot where it is. */
export function staysInVoice(client: CustomClient, guildId: string) {
	const { on, channels } = alwaysOnSetting(guildId);
	return keepsSeat(on, channels, seatOf(client, guildId));
}

/** Whether the leave sweep must leave a helper where it is: only in a 24/7 channel. */
export function helperStays(connection: Pick<NativeConnection, "guildId" | "channelId">) {
	return alwaysOnSetting(connection.guildId).channels.includes(connection.channelId);
}

function want(guildId: string, channelId: string) {
	const state = stateOf(guildId);
	if (!state.wanted.includes(channelId)) state.wanted.push(channelId);
}

/**
 * The leave sweep took the main bot out of a channel. If it held a 24/7
 * channel before, that is a session elsewhere ending, and it goes back.
 */
export function returnAfterLeave(guildId: string) {
	const home = states.get(guildId)?.home;
	if (home) want(guildId, home);
}

/**
 * A helper lost its seat. When the helper itself went (its process or login),
 * its 24/7 channel gets a bot again; when someone moved or disconnected it,
 * that is obeyed.
 */
export function helperSeatLost(guildId: string, channelId: string, reason: string) {
	if (reason !== "sidecarExited" && reason !== "botGone") return;
	if (helperStays({ guildId, channelId })) want(guildId, channelId);
}

/**
 * 24/7 channels waiting for a bot that a helper could go to now, so auto-join
 * leaves enough helpers for them. Before the first sweep, that is all of them.
 */
export function channelsAwaitingBot(client: CustomClient, guildId: string, now = Date.now()): string[] {
	const { channels } = alwaysOnSetting(guildId);
	const state = states.get(guildId);
	return channels.filter(
		(id) =>
			(!state?.seen?.includes(id) || state.wanted.includes(id)) &&
			now >= (state?.retryAt.get(id) ?? 0) &&
			seatOf(client, guildId) !== id &&
			!helperConnectionIn(guildId, id) &&
			!!playable(client, guildId, id),
	);
}

/** One pass over every server the bot is in. Called from the leave sweep. */
export function sweepAlwaysOn(client: CustomClient, now = Date.now()) {
	for (const guildId of client.guilds.cache.keys()) {
		const { on, channels } = alwaysOnSetting(guildId);
		if (!on) {
			states.delete(guildId);
			continue;
		}
		const state = stateOf(guildId);
		const connection = getConnection(guildId);
		const connectedTo = !connection
			? null
			: "channelId" in connection
				? connection.channelId
				: connection.joinConfig.channelId;
		if (connectedTo && channels.includes(connectedTo)) state.home = connectedTo;
		const plan = planSeats({
			on,
			channels,
			seen: state.seen,
			wanted: state.wanted,
			connected: !!connection,
			connectedTo,
			seatedIn: seatOf(client, guildId),
			strandedIn: state.strandedIn,
			helpersIn: channels.filter((id) => !!helperConnectionIn(guildId, id) || helperJoinPending(guildId, id)),
			reachable: (id) => !!playable(client, guildId, id)?.joinable,
		});
		state.seen = plan.seen;
		state.strandedIn = plan.strandedIn;
		state.wanted = plan.wanted;
		// Switched on, or added: the radio of a bot already there comes on with it
		const main = client.player.get(guildId);
		if (main && (plan.armMain || (connectedTo && plan.arm.includes(connectedTo)))) arm(main);
		for (const seat of helperConnections()) {
			const player = helperPlayers.get(seat.key);
			if (player && seat.guildId === guildId && plan.arm.includes(seat.channelId)) arm(player);
		}
		for (const id of plan.arm) state.retryAt.delete(id);

		if (plan.join) {
			if (!join(client, guildId, plan.join) && channels.includes(plan.join)) want(guildId, plan.join);
		} else if (main && connection) {
			startRadio(client, main, seatOf(client, guildId), now);
		}
		for (const channelId of plan.send) sendHelper(client, guildId, channelId, state, now);
	}
	for (const seat of helperConnections()) {
		if (!helperStays(seat)) continue;
		const player = helperPlayers.get(seat.key) ?? seatHelper(client, seat);
		if (player) startRadio(client, player, seat.channelId, now);
	}
	for (const guildId of states.keys()) {
		if (!client.guilds.cache.has(guildId)) states.delete(guildId);
	}
}

function arm(player: CustomAudioPlayer) {
	player.customSetting.autoSuggest = true;
	radioOf(player).retryAt = 0;
}

/** A 24/7 channel a bot can be heard in: a stage would take it in as audience. */
function playable(client: CustomClient, guildId: string, channelId: string): VoiceBasedChannel | null {
	const channel = client.guilds.cache.get(guildId)?.channels.cache.get(channelId);
	return channel?.type === ChannelType.GuildVoice ? channel : null;
}

/** Take the main bot to a channel. False when it cannot go. */
function join(client: CustomClient, guildId: string, channelId: string) {
	const guild = client.guilds.cache.get(guildId);
	const channel = playable(client, guildId, channelId);
	if (!guild || !channel?.joinable) return false;
	log.info(`24/7 mode: joining channel ${channelId}`, { guild: guildId });
	const connection = joinVoice(channel, guild);
	const player = getAudioPlayer(client, guildId, channel, guildLanguage(guild));
	if (!player) return false;
	connection.subscribe(player);
	return true;
}

/** Send a free helper to a channel, if there is one; the channel stays wanted until it is seated. */
function sendHelper(client: CustomClient, guildId: string, channelId: string, state: GuildState, now: number) {
	const warnOnce = (reason: string) => {
		if (state.warned.has(channelId)) return;
		state.warned.add(channelId);
		log.warn(`24/7 mode: no bot for channel ${channelId}: ${reason}`, { guild: guildId });
	};
	const channel = playable(client, guildId, channelId);
	if (!channel) return warnOnce("it is gone, or not a voice channel");
	if (now < (state.retryAt.get(channelId) ?? 0)) return;
	// None yet, such as right after a start while they log in
	if (!runningFleet()?.hasFreeHelper(guildId)) return;
	log.info(`24/7 mode: sending a helper to channel ${channelId}`, { guild: guildId });
	joinHelperVoice(channel).then(
		(seat) => {
			state.warned.delete(channelId);
			state.wanted = state.wanted.filter((id) => id !== channelId);
			seatHelper(client, seat);
		},
		(error: unknown) => {
			// Taken by another channel first, or its helper went: the next sweep
			// looks again. No answer in time is Discord not letting it in.
			if (error instanceof JoinRefused && error.reason !== "timedOut") return;
			state.retryAt.set(channelId, Date.now() + HELPER_RETRY_MS);
			warnOnce(error instanceof Error ? error.message : String(error));
		},
	);
}

/** The player of a helper seated with no command behind it (24/7 mode, auto-join), made if it has none yet. */
export function seatHelper(client: CustomClient, seat: NativeConnection): CustomAudioPlayer | null {
	const guild = client.guilds.cache.get(seat.guildId);
	const channel = playable(client, seat.guildId, seat.channelId);
	if (!guild || !channel) return null;
	// In the scope of its channel, "the server's player" is the helper's. It
	// may have left again since, and then the main bot's must not be touched.
	if (helperConnectionIn(seat.guildId, seat.channelId) !== seat) return null;
	return withVoiceScope({ guildId: seat.guildId, channelId: seat.channelId }, () =>
		getAudioPlayer(client, seat.guildId, channel, guildLanguage(guild)),
	);
}

/** Whether any queue this bot plays plays, waits out a gap or is paused. */
function active(player: CustomAudioPlayer) {
	return [player, ...(player.helper ? [] : extraQueues(player.guildId))].some(
		(queue) => queue.isPaused || queue.isPlaying || queue.wait !== null,
	);
}

/** People, not bots, in a voice channel. */
function listenersAt(client: CustomClient, guildId: string, channelId: string) {
	const channel = client.guilds.cache.get(guildId)?.channels.cache.get(channelId);
	return channel?.isVoiceBased() ? channel.members.filter((member) => !member.user.bot).size : null;
}

/**
 * Whether a helper only keeps a 24/7 channel warm: nobody is there and nothing
 * is on, so a restart of the helpers cuts nobody off. It is sent back after.
 */
export function helperResting(client: CustomClient, guildId: string, channelId: string) {
	const seat = helperConnectionIn(guildId, channelId);
	if (!seat || !helperStays(seat) || listenersAt(client, guildId, channelId) !== 0) return false;
	const player = helperPlayers.get(seat.key);
	return !player || (!active(player) && !player.queue.length);
}

function startRadio(client: CustomClient, player: CustomAudioPlayer, channelId: string | null, now: number) {
	if (player.closed || !channelId) return;
	const { guildId } = player;
	const radio = radioOf(player);
	const go = shouldStartRadio({
		active: active(player),
		// Schedules play on the main bot
		scheduled: !player.helper && hasSchedule(guildId),
		listeners: listenersAt(client, guildId, channelId),
		radio: player.customSetting.autoSuggest === true,
		starting: radio.starting,
		retryAt: radio.retryAt,
		now,
	});
	if (!go) return;
	radio.starting = true;
	// A helper that left has its player dropped, not closed
	const gone = () =>
		player.closed || (!!player.helper && helperPlayers.get(player.voiceKey) !== player);
	void (async () => {
		try {
			if (!player.queue.length && !(await topUpRadio(player))) {
				// Nothing to go on yet, such as a server with no listening history
				radio.retryAt = Date.now() + RADIO_RETRY_MS;
				return;
			}
			// Someone may have started something meanwhile
			if (gone() || active(player) || !player.queue.length) return;
			log.info(`24/7 mode: starting the radio in channel ${channelId}`, { guild: guildId });
			await playNext(player);
			// A pick that failed to load, or was refused, left nothing playing:
			// wait before the next try rather than going again every sweep
			if (!player.isPlaying) radio.retryAt = Date.now() + RADIO_RETRY_MS;
		} catch (error) {
			log.warn("24/7 mode could not start the radio", { guild: guildId, error });
			radio.retryAt = Date.now() + RADIO_RETRY_MS;
		} finally {
			radio.starting = false;
		}
	})();
}

/**
 * The leave sweep would have left for an empty channel, but 24/7 mode keeps
 * the bot there: stop the radio instead of playing to nobody. A song a person
 * queued plays out. The radio starts again once someone joins (startRadio).
 */
export function quietRadio(player: CustomAudioPlayer) {
	if (
		!shouldQuietRadio({
			radio: player.customSetting.autoSuggest === true,
			playing: player.isPlaying && !player.isPaused,
			onlyRadioQueued: player.queue.every((item) => isRadioPick(player.voiceKey, item.url)),
		})
	) {
		return;
	}
	log.info("24/7 mode: nobody is listening, stopping the radio", { guild: player.guildId });
	player.queue = [];
	clearRadioPicks(player.voiceKey);
	// Ended outright: a skip would tell the radio the song was not liked
	player.endPlayback();
}
