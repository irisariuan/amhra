import { ChannelType, type VoiceBasedChannel } from "discord.js";
import type { CustomAudioPlayer, CustomClient } from "../custom";
import { JoinRefused, runningFleet } from "../fleet/fleet";
import { helperHasLeft, helperPlayers } from "../fleet/players";
import { withVoiceScope } from "../fleet/scope";
import { logger } from "../log/logger";
import {
	HELPER_RETRY_MS,
	helperRetryMs,
	keepsSeat,
	planSeats,
	RADIO_RETRY_MS,
	TAKE_BACK_IDLE_MS,
	shouldQuietRadio,
	shouldStartRadio,
} from "./alwaysOnPlan";
import { alwaysOnSetting, returnsAfter } from "./alwaysOnSetting";
import {
	destroyAudioPlayer,
	disconnectConnection,
	getAudioPlayer,
	getConnection,
	joinVoice,
	playNext,
} from "./core";
import { clearRadioPicks } from "./listenHistory";
import {
	helperConnectionIn,
	helperConnections,
	helperJoinPending,
	joinHelperVoice,
	pendingHelperChannels,
	type NativeConnection,
	voiceProblem,
	voiceReady,
} from "./native";
import { extraQueues } from "./queues";
import { hasSchedule } from "./schedule";
import { onSeatLost, type SeatLoss } from "./seatLoss";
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
	/** The 24/7 channel the main bot was moved out of, to go back to */
	movedFrom: string | null;
	/** With no channel picked: where the main bot was when it lost its place */
	back: string | null;
	/** A seat seen with no connection behind it on the last sweep */
	strandedIn: string | null;
	/** Channels we could not join, so the log says it once */
	warned: Set<string>;
	/** How sending a bot to each channel has gone */
	tries: Map<string, SeatTries>;
}

interface SeatTries {
	/** Times in a row a bot could not get in, or did not last */
	failures: number;
	/** No bot is sent before this */
	retryAt: number;
	/** When the last one was seated */
	seatedAt: number | null;
}

const states = new Map<string, GuildState>();

function stateOf(guildId: string): GuildState {
	let state = states.get(guildId);
	if (!state) {
		state = {
			seen: null,
			wanted: [],
			home: null,
			movedFrom: null,
			back: null,
			strandedIn: null,
			warned: new Set(),
			tries: new Map(),
		};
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

function triesOf(state: GuildState, channelId: string): SeatTries {
	let tries = state.tries.get(channelId);
	if (!tries) {
		tries = { failures: 0, retryAt: 0, seatedAt: null };
		state.tries.set(channelId, tries);
	}
	return tries;
}

/**
 * A bot did not get into its 24/7 channel, or did not last there: wait
 * longer each time, so one that keeps failing does not join and leave forever.
 */
function sendAgain(guildId: string, channelId: string, waitMs?: number) {
	// Switched off, or the channel taken off the list, meanwhile
	if (!helperStays({ guildId, channelId })) return;
	want(guildId, channelId);
	holdOff(stateOf(guildId), channelId, waitMs);
}

/** Count a failure for a channel, and wait before the next try. */
function holdOff(state: GuildState, channelId: string, waitMs?: number) {
	const now = Date.now();
	const tries = triesOf(state, channelId);
	// One that held its seat for a while was fine
	if (tries.seatedAt !== null && now - tries.seatedAt >= HELPER_RETRY_MS) tries.failures = 0;
	tries.seatedAt = null;
	tries.failures++;
	tries.retryAt = now + (waitMs ?? helperRetryMs(tries.failures));
}

/**
 * The leave sweep took the main bot out of a channel. If it held a 24/7
 * channel before, that is a session elsewhere ending, and it goes back.
 */
export function returnAfterLeave(guildId: string) {
	const state = states.get(guildId);
	if (!state) return;
	const { movedFrom } = state;
	state.movedFrom = null;
	if (movedFrom) want(guildId, movedFrom);
	else if (state.home && returnsAfter(guildId, "session")) want(guildId, state.home);
}

/** A bot lost its place in a channel: it goes back where the server asks for that. */
export function noteSeatLost({ guildId, channelId, cause, main }: SeatLoss) {
	const { on, channels } = alwaysOnSetting(guildId);
	if (!on) return;
	const returns = returnsAfter(guildId, cause);
	if (!main) {
		if (returns) sendAgain(guildId, channelId);
		return;
	}
	const state = stateOf(guildId);
	if (cause === "move") {
		// It follows the move and plays on there; the sweep takes it back
		if (returns && channels.includes(channelId)) state.movedFrom ??= channelId;
		return;
	}
	state.movedFrom = null;
	state.back = null;
	if (!returns) return;
	if (channels.includes(channelId)) sendAgain(guildId, channelId);
	else if (channels.length) {
		// Lost in another channel, it goes back to the 24/7 one it held
		if (state.home) want(guildId, state.home);
	} else {
		state.back = channelId;
		holdOff(state, channelId);
	}
}
onSeatLost(noteSeatLost);

/**
 * A helper lost its seat, for one of the fleet's reasons: someone removed or
 * moved it, or the helper itself went (its process, login or connection).
 */
export function helperSeatLost(guildId: string, channelId: string, reason: string) {
	// Restarted on purpose, on a newer build: not a loss, whatever was chosen
	if (reason === "restarted") return sendAgain(guildId, channelId);
	const cause = reason === "removed" ? "disconnect" : reason === "moved" ? "move" : "connection";
	noteSeatLost({ guildId, channelId, cause, main: false });
}

/** Whether bots failed to get into, or last in, this 24/7 channel and none is sent for now. */
export function heldOff(guildId: string, channelId: string, now = Date.now()) {
	return now < (states.get(guildId)?.tries.get(channelId)?.retryAt ?? 0);
}

/**
 * How a helper join that 24/7 mode did not start went, for a channel that was
 * waiting for a bot: a sweep since may have taken it for one in the channel,
 * so after a failure it is asked for again.
 */
export function noteHelperJoin(guildId: string, channelId: string, error?: unknown) {
	if (!helperStays({ guildId, channelId })) return;
	if (error !== undefined) sendAgain(guildId, channelId, passing(error) ? undefined : HELPER_RETRY_MS);
	else triesOf(stateOf(guildId), channelId).seatedAt = Date.now();
}

/**
 * Whether a failed join may work the next moment. No answer in time is Discord
 * not letting the helper in: that takes a while to change.
 */
export function passing(error: unknown) {
	return error instanceof JoinRefused && error.reason !== "timedOut";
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
			!heldOff(guildId, id, now) &&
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
		const connectedTo = connection?.channelId ?? null;
		if (connection) state.back = null;
		if (connectedTo && channels.includes(connectedTo)) state.home = connectedTo;
		if (connectedTo && keepsSeat(on, channels, connectedTo)) triesOf(state, connectedTo).seatedAt ??= now;
		if (takeBack(client, guildId, state, connectedTo, now)) continue;
		const mayTry = (id: string) => now >= (state.tries.get(id)?.retryAt ?? 0);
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
			helpersGoing: pendingHelperChannels(guildId),
			reachable: (id) => mayTry(id) && !!playable(client, guildId, id)?.joinable,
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
		for (const id of plan.arm) state.tries.delete(id);

		if (plan.join) {
			if (!join(client, guildId, plan.join) && channels.includes(plan.join)) want(guildId, plan.join);
		} else if (state.back && !channels.length && mayTry(state.back)) {
			// While the voice program is down, it only waits
			if (!join(client, guildId, state.back) && voiceReady()) state.back = null;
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

/**
 * Take the main bot out of the channel someone moved it to, for the 24/7 one it
 * was moved from; it joins that on the next sweep. Members' songs play out first.
 */
function takeBack(
	client: CustomClient,
	guildId: string,
	state: GuildState,
	connectedTo: string | null,
	now: number,
) {
	const { movedFrom } = state;
	if (!movedFrom || !connectedTo) return false;
	if (
		connectedTo === movedFrom ||
		// A helper holds it by now, or the server changed its mind
		helperConnectionIn(guildId, movedFrom) ||
		!returnsAfter(guildId, "move") ||
		!helperStays({ guildId, channelId: movedFrom })
	) {
		state.movedFrom = null;
		return false;
	}
	const main = client.player.get(guildId);
	if (main && neededHere(main, now)) return false;
	const connection = getConnection(guildId);
	if (!connection) return false;
	log.info(`24/7 mode: going back to channel ${movedFrom} after a move`, { guild: guildId });
	state.movedFrom = null;
	destroyAudioPlayer(client, guildId);
	disconnectConnection(connection);
	sendAgain(guildId, movedFrom);
	// Moved between two 24/7 channels: the helper there made way for it
	if (helperStays({ guildId, channelId: connectedTo })) want(guildId, connectedTo);
	return true;
}

/** Whether members still have something on, waiting or scheduled with the main bot. */
function neededHere(main: CustomAudioPlayer, now: number) {
	if (hasSchedule(main.guildId)) return true;
	if (extraQueues(main.guildId).some((queue) => queue.busy || queue.wait !== null || queue.queue.length)) return true;
	if (active(main)) return !onlyRadio(main) || !main.nowPlaying?.radio;
	return main.queue.length > 0 || now - (main.idleSince ?? now) < TAKE_BACK_IDLE_MS;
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
	if (!guild || !channel?.joinable || !voiceReady()) return false;
	log.info(`24/7 mode: joining channel ${channelId}`, { guild: guildId });
	joinVoice(channel);
	return !!getAudioPlayer(client, guildId, channel, guildLanguage(guild));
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
	if (now < triesOf(state, channelId).retryAt) return;
	// None yet, such as right after a start while they log in
	if (!runningFleet()?.hasFreeHelper(guildId)) return;
	log.info(`24/7 mode: sending a helper to channel ${channelId}`, { guild: guildId });
	joinHelperVoice(channel).then(
		(seat) => {
			state.warned.delete(channelId);
			state.wanted = state.wanted.filter((id) => id !== channelId);
			triesOf(state, channelId).seatedAt = Date.now();
			seatHelper(client, seat);
		},
		(error: unknown) => {
			// A sweep since took the join on its way for a bot in the channel, so
			// it is asked for again
			sendAgain(guildId, channelId, passing(error) ? undefined : HELPER_RETRY_MS);
			if (!passing(error)) warnOnce(error instanceof Error ? error.message : String(error));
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
	return [player, ...extraQueues(player.voiceKey)].some(
		(queue) => queue.isPaused || queue.busy || queue.wait !== null,
	);
}

/** People, not bots, in a voice channel. */
function listenersAt(client: CustomClient, guildId: string, channelId: string) {
	const channel = client.guilds.cache.get(guildId)?.channels.cache.get(channelId);
	return channel?.isVoiceBased() ? channel.members.filter((member) => !member.user.bot).size : null;
}

/** Helpers in a 24/7 channel past the time they would have left any other one. */
const overdue = new WeakSet<NativeConnection>();

/** What the leave sweep found for a helper in a 24/7 channel: due to leave, or not (any more). */
export function noteOverdue(seat: NativeConnection, due: boolean) {
	if (due) overdue.add(seat);
	else overdue.delete(seat);
}

/**
 * Whether a helper only keeps a 24/7 channel warm: nobody is there and nothing
 * is on, so taking it away cuts nobody off. It is sent back after. A paused
 * song or a queue left behind counts as nothing once the helper would have
 * left any other channel, and lost it.
 */
export function helperResting(client: CustomClient, guildId: string, channelId: string) {
	const seat = helperConnectionIn(guildId, channelId);
	if (!seat || !helperStays(seat) || hasSchedule(seat.key) || listenersAt(client, guildId, channelId) !== 0) return false;
	const player = helperPlayers.get(seat.key);
	if (!player || (!active(player) && !player.queue.length)) return true;
	return (
		overdue.has(seat) &&
		[player, ...extraQueues(seat.key)].every((queue) => queue.wait === null && (queue.isPaused || !queue.busy))
	);
}

/** Helpers auto-join sent that nobody has asked anything of yet. */
const uncalled = new WeakSet<NativeConnection>();

/** Auto-join seated this helper: it may be taken away until someone wants it there. */
export function noteAutoJoined(seat: NativeConnection) {
	uncalled.add(seat);
}

/**
 * Someone asked for music, or for a bot, in this channel: a helper that
 * auto-join sent there is theirs now, and is not lent to another channel.
 */
export function claimHelper(guildId: string, channelId: string) {
	const seat = helperConnectionIn(guildId, channelId);
	if (seat) uncalled.delete(seat);
}

/**
 * Whether auto-join sent this helper and it has not been used since: no song
 * so far and none queued. People may be in the channel; nothing they hear stops.
 */
export function helperUnused(seat: NativeConnection) {
	if (!uncalled.has(seat) || helperStays(seat) || hasSchedule(seat.key)) return false;
	const player = helperPlayers.get(seat.key);
	return !player || (!player.playCounter && !active(player) && !player.queue.length);
}

/** Whether restarting the helpers takes nothing from anyone in this channel. */
export function helperIdle(client: CustomClient, guildId: string, channelId: string) {
	const seat = helperConnectionIn(guildId, channelId);
	return !!seat && (helperUnused(seat) || helperResting(client, guildId, channelId));
}

/** A helper another channel can spare: resting in a 24/7 channel, else sent by auto-join and unused. */
function spareHelper(client: CustomClient, guildId: string, channelId: string) {
	const others = helperConnections().filter((seat) => seat.guildId === guildId && seat.channelId !== channelId);
	return others.find((seat) => helperResting(client, guildId, seat.channelId)) ?? others.find(helperUnused);
}

/** Whether a helper can come to a channel: a free one, one on its way, or one another channel can spare. */
export function helperAvailable(client: CustomClient, guildId: string, channelId: string) {
	return (
		!!runningFleet()?.hasFreeHelper(guildId) ||
		helperJoinPending(guildId, channelId) ||
		!!spareHelper(client, guildId, channelId)
	);
}

/**
 * Whether a bot can play in this channel. Helpers have a voice program of
 * their own, so they still can while the main bot's keeps stopping.
 */
export function voiceReachable(client: CustomClient, guildId: string, channelId: string) {
	if (voiceReady()) return true;
	if (voiceProblem() === "missing") return false;
	return !!helperConnectionIn(guildId, channelId) || helperAvailable(client, guildId, channelId);
}

/**
 * Bring a helper to the channel someone asked for music in. With none free,
 * one is borrowed from an empty 24/7 channel, which gets a bot again as soon
 * as one is free, such as this one once it leaves; or one is taken that
 * auto-join sent somewhere and nobody used.
 */
export async function callHelper(client: CustomClient, channel: VoiceBasedChannel): Promise<NativeConnection> {
	const guildId = channel.guild.id;
	if (
		!helperConnectionIn(guildId, channel.id) &&
		!helperJoinPending(guildId, channel.id) &&
		!runningFleet()?.hasFreeHelper(guildId)
	) {
		const lent = spareHelper(client, guildId, channel.id);
		if (lent) {
			log.info(`Lending the helper in channel ${lent.channelId} to ${channel.id}`, { guild: guildId });
			if (helperStays(lent)) want(guildId, lent.channelId);
			lent.disconnect();
		}
	}
	const seat = await joinHelperVoice(channel);
	// The join may have been auto-join's, already on its way
	uncalled.delete(seat);
	return seat;
}

function startRadio(client: CustomClient, player: CustomAudioPlayer, channelId: string | null, now: number) {
	if (player.closed || !channelId) return;
	const { guildId } = player;
	const radio = radioOf(player);
	const go = shouldStartRadio({
		active: active(player),
		scheduled: hasSchedule(player.voiceKey),
		listeners: listenersAt(client, guildId, channelId),
		radio: player.customSetting.autoSuggest === true,
		starting: radio.starting,
		retryAt: radio.retryAt,
		now,
	});
	if (!go) return;
	radio.starting = true;
	// A helper that left has its player dropped, not closed
	const gone = () => player.closed || helperHasLeft(player);
	void (async () => {
		try {
			if (!player.upNext && !(await topUpRadio(player))) {
				// Nothing to go on yet, such as a server with no listening history
				radio.retryAt = Date.now() + RADIO_RETRY_MS;
				return;
			}
			// Someone may have started something meanwhile
			if (gone() || active(player) || !player.upNext) return;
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
	if (!onlyRadio(player)) return;
	log.info("24/7 mode: nobody is listening, stopping the radio", { guild: player.guildId });
	player.radioQueue = [];
	clearRadioPicks(player.voiceKey);
	// Ended outright: a skip would tell the radio the song was not liked
	player.endPlayback();
}

/** Whether the radio is all a bot has on: it plays, and no person's song waits. */
export function onlyRadio(player: CustomAudioPlayer) {
	return shouldQuietRadio({
		radio: player.customSetting.autoSuggest === true,
		playing: player.isPlaying && !player.isPaused,
		onlyRadioQueued: !player.queue.length,
	});
}
