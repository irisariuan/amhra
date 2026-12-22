import { ChannelType } from "discord.js";
import type { CustomAudioPlayer, CustomClient } from "../custom";
import { logger } from "../log/logger";
import { serverValue } from "../serverSetting";
import {
	keepsSeat,
	planSeat,
	RADIO_RETRY_MS,
	shouldQuietRadio,
	shouldStartRadio,
} from "./alwaysOnPlan";
import { getAudioPlayer, getConnection, joinVoice, playNext } from "./core";
import { clearRadioPicks, isRadioPick } from "./listenHistory";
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
	seen: string | null;
	pending: boolean;
	starting: boolean;
	retryAt: number;
	/** A seat seen with no connection behind it on the last sweep */
	strandedIn: string | null;
	/** The last channel we could not join, so the log says it once */
	warned: string | null;
}

const states = new Map<string, GuildState>();

function stateOf(guildId: string): GuildState {
	let state = states.get(guildId);
	if (!state) {
		state = { seen: null, pending: false, starting: false, retryAt: 0, strandedIn: null, warned: null };
		states.set(guildId, state);
	}
	return state;
}

function settingOf(guildId: string) {
	const on = serverValue(guildId, "alwaysOn") === true;
	return { on, channelId: on ? (serverValue(guildId, "alwaysOnChannel") ?? null) : null };
}

/** Where the main bot sits in voice in a server, if anywhere. */
function seatOf(client: CustomClient, guildId: string) {
	return client.guilds.cache.get(guildId)?.members.me?.voice.channelId ?? null;
}

/** Whether the leave sweep must leave the main bot where it is. */
export function staysInVoice(client: CustomClient, guildId: string) {
	const { on, channelId } = settingOf(guildId);
	return keepsSeat(on, channelId, seatOf(client, guildId));
}

/**
 * The leave sweep took the bot out of a channel: in a server with a 24/7
 * channel, that is a session elsewhere ending, and it goes back.
 */
export function returnAfterLeave(guildId: string) {
	if (settingOf(guildId).channelId) stateOf(guildId).pending = true;
}

/** One pass over every server the bot is in. Called from the leave sweep. */
export function sweepAlwaysOn(client: CustomClient, now = Date.now()) {
	for (const guildId of client.guilds.cache.keys()) {
		const { on, channelId } = settingOf(guildId);
		const state = states.get(guildId);
		if (!on && !state) continue;
		const current = stateOf(guildId);
		const plan = planSeat({
			on,
			channelId,
			seen: current.seen,
			pending: current.pending,
			connected: !!getConnection(guildId),
			seatedIn: seatOf(client, guildId),
			strandedIn: current.strandedIn,
		});
		current.seen = plan.seen;
		current.strandedIn = plan.strandedIn;
		current.pending = plan.pending;
		if (!on) {
			states.delete(guildId);
			continue;
		}
		if (plan.arm) {
			// Switched on, or moved: the radio comes on with it, and the next
			// sweep may start it at once
			const player = client.player.get(guildId);
			if (player && !player.helper) player.customSetting.autoSuggest = true;
			current.retryAt = 0;
		}
		if (plan.join) {
			if (!join(client, guildId, plan.join, current)) current.pending = !!channelId;
			continue;
		}
		startRadio(client, guildId, current, now);
	}
	for (const guildId of states.keys()) {
		if (!client.guilds.cache.has(guildId)) states.delete(guildId);
	}
}

function join(client: CustomClient, guildId: string, channelId: string, state: GuildState) {
	const guild = client.guilds.cache.get(guildId);
	const channel = guild?.channels.cache.get(channelId);
	// A stage would take the bot in as audience, where nobody hears it
	if (!guild || channel?.type !== ChannelType.GuildVoice || !channel.joinable) {
		if (state.warned !== channelId) {
			state.warned = channelId;
			log.warn(`24/7 mode: cannot join channel ${channelId}`, { guild: guildId });
		}
		return false;
	}
	state.warned = null;
	log.info(`24/7 mode: joining channel ${channelId}`, { guild: guildId });
	const connection = joinVoice(channel, guild);
	const player = getAudioPlayer(client, guildId, channel, guildLanguage(guild));
	if (!player) return false;
	connection.subscribe(player);
	return true;
}

/** Whether any of the server's queues plays, waits out a gap or is paused. */
function active(player: CustomAudioPlayer) {
	return [player, ...extraQueues(player.guildId)].some(
		(queue) => queue.isPaused || queue.isPlaying || queue.wait !== null,
	);
}

function startRadio(client: CustomClient, guildId: string, state: GuildState, now: number) {
	const player = client.player.get(guildId);
	const channel = client.guilds.cache.get(guildId)?.members.me?.voice.channel;
	if (!player || player.closed || !channel || !getConnection(guildId)) return;
	const go = shouldStartRadio({
		active: active(player),
		scheduled: hasSchedule(guildId),
		listeners: channel.members.filter((member) => !member.user.bot).size,
		radio: player.customSetting.autoSuggest === true,
		starting: state.starting,
		retryAt: state.retryAt,
		now,
	});
	if (!go) return;
	state.starting = true;
	void (async () => {
		try {
			if (!player.queue.length && !(await topUpRadio(player))) {
				// Nothing to go on yet, such as a server with no listening history
				state.retryAt = Date.now() + RADIO_RETRY_MS;
				return;
			}
			// Someone may have started something meanwhile
			if (player.closed || active(player) || !player.queue.length) return;
			log.info("24/7 mode: starting the radio", { guild: guildId });
			await playNext(player);
			// A pick that failed to load, or was refused, left nothing playing:
			// wait before the next try rather than going again every sweep
			if (!player.isPlaying) state.retryAt = Date.now() + RADIO_RETRY_MS;
		} catch (error) {
			log.warn("24/7 mode could not start the radio", { guild: guildId, error });
			state.retryAt = Date.now() + RADIO_RETRY_MS;
		} finally {
			state.starting = false;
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
			onlyRadioQueued: player.queue.every((item) => isRadioPick(player.guildId, item.url)),
		})
	) {
		return;
	}
	log.info("24/7 mode: nobody is listening, stopping the radio", { guild: player.guildId });
	player.queue = [];
	clearRadioPicks(player.guildId);
	// Ended outright: a skip would tell the radio the song was not liked
	player.endPlayback();
}
