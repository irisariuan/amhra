import type { CustomClient } from "../custom";
import { logger } from "../log/logger";
import { serverValue } from "../serverSetting";
import {
	destroyAudioPlayer,
	disconnectConnection,
	getConnection,
} from "./core";
import { type LeaveLimits, type LeaveReason, planLeave } from "./leavePlan";
import { extraQueues } from "./queues";
import { hasSchedule } from "./schedule";
import { helperConnections } from "./native";
import { helperPlayers } from "../fleet/players";
import { helperStays, noteOverdue, onlyRadio, quietRadio, returnAfterLeave, staysInVoice, sweepAlwaysOn } from "./alwaysOn";

const log = logger("voice");

/**
 * Asks every player whether the bot should still be in its voice channel.
 *
 * The decision itself lives in `leavePlan.ts`; this is the part that reads the
 * live state and acts on the answer. It runs on a sweep rather than on armed
 * timers because the two conditions it watches — a player going idle and a
 * channel emptying out — are states, not events, and a state that is re-read
 * cannot be missed. A pause that arms no timer, a timer cleared by the next
 * track, a timer that fires early and gives up: none of those have anywhere to
 * happen here.
 *
 * The interval also bounds how late a departure can be, so it wants to be well
 * under the shortest limit anyone would sensibly configure.
 */
export const SWEEP_INTERVAL_MS = 15_000;

/**
 * Read per sweep: the dashboard can change these while the bot is running.
 * Each server's own, else the ones for every server (lib/serverSetting.ts).
 */
function limits(guildId: string): LeaveLimits {
	return {
		inactivityMs: serverValue(guildId, "autoLeaveMs") ?? 15 * 60 * 1000,
		aloneMs: serverValue(guildId, "autoLeaveAloneMs") ?? 60 * 1000,
	};
}

/**
 * How many people are in the bot's voice channel, not counting bots.
 *
 * Null means the question could not be answered — the bot is not in a channel,
 * or the gateway has not told us about it yet — which the planner is careful
 * to treat as unknown rather than as empty.
 */
export function listenersIn(
	client: CustomClient,
	guildId: string,
): number | null {
	const channel = client.guilds.cache.get(guildId)?.members?.me?.voice?.channel;
	if (!channel) return null;
	return channel.members.filter(member => !member.user.bot).size;
}

function leave(client: CustomClient, guildId: string, reason: LeaveReason) {
	// A session away from the 24/7 channel is over: go back to it
	returnAfterLeave(guildId);
	log.info(`Leaving voice: ${reason === "alone" ? "nobody left in the channel" : "inactive"}`, { guild: guildId });
	// Read before the player goes: in native mode the connection is the
	// sidecar's, and tearing the player down first would lose the handle.
	const connection = getConnection(guildId);
	destroyAudioPlayer(client, guildId);
	if (connection) disconnectConnection(connection);
}

/** One pass over every live player. Exported for tests and manual triggering. */
export function sweepLeave(client: CustomClient, now = Date.now()) {
	for (const [guildId, player] of client.player) {
		// 24/7 mode: the clocks still run, but they never send it away
		const stays = staysInVoice(client, guildId);
		const plan = planLeave(
			{
				// A paused player is not producing audio, and that is exactly
				// the case the old timers left running forever. The other
				// queues keep the bot busy on their own, as does a gap.
				busy: [player, ...extraQueues(guildId)].some(
					(queue) => !queue.isPaused && (queue.isPlaying || queue.wait !== null),
				),
				listeners: listenersIn(client, guildId),
				idleSince: player.idleSince,
				aloneSince: player.aloneSince,
				scheduled: hasSchedule(guildId),
			},
			limits(guildId),
			now,
		);
		if (plan.action === "wait") {
			player.idleSince = plan.idleSince;
			player.aloneSince = plan.aloneSince;
			continue;
		}
		if (stays) {
			// Left alone: stop the radio rather than play to nobody
			quietRadio(player);
			continue;
		}
		leave(client, guildId, plan.reason);
	}
	sweepHelpers(client, now);
	sweepOrphans(client, now);
	sweepAlwaysOn(client, now);
}

/** Idle and alone times of helpers seated with no player yet. */
const bareHelpers = new Map<string, { idleSince: number | null; aloneSince: number | null }>();

/**
 * The same rules for every helper: it leaves its channel when idle or alone
 * for as long as the main bot would.
 */
function sweepHelpers(client: CustomClient, now: number) {
	const seen = new Set<string>();
	for (const connection of helperConnections()) {
		seen.add(connection.key);
		const player = helperPlayers.get(connection.key);
		const channel = client.guilds.cache.get(connection.guildId)?.channels.cache.get(connection.channelId);
		const listeners =
			channel?.isVoiceBased() ? channel.members.filter((member) => !member.user.bot).size : null;
		const carried = player ?? bareHelpers.get(connection.key);
		const extras = extraQueues(connection.key);
		const busy = [...(player ? [player] : []), ...extras].some(
			(queue) => !queue.isPaused && (queue.isPlaying || queue.wait !== null),
		);
		const scheduled = hasSchedule(connection.key);
		// The main bot was moved into this channel: a helper with nothing
		// but the radio steps aside, so commands here reach the main bot again and
		// the two do not play over each other. A paused song, a queue or a
		// schedule is kept; the normal idle timeout handles those.
		const mainHere =
			client.guilds.cache.get(connection.guildId)?.members.me?.voice.channelId === connection.channelId;
		const empty = !busy && (!player || (!player.nowPlaying && player.queue.length === 0));
		if (mainHere && !scheduled && extras.every((queue) => !queue.nowPlaying && !queue.queue.length) && (empty || (player && onlyRadio(player)))) {
			log.info(`Helper leaving channel ${connection.channelId}: the main bot is here`, { guild: connection.guildId });
			connection.disconnect();
			continue;
		}
		const plan = planLeave(
			{
				busy,
				listeners,
				idleSince: carried?.idleSince ?? null,
				aloneSince: carried?.aloneSince ?? null,
				scheduled,
			},
			limits(connection.guildId),
			now,
		);
		const stays = helperStays(connection);
		if (stays) noteOverdue(connection, plan.action === "leave");
		if (plan.action === "wait") {
			if (player) {
				player.idleSince = plan.idleSince;
				player.aloneSince = plan.aloneSince;
			} else {
				bareHelpers.set(connection.key, { idleSince: plan.idleSince, aloneSince: plan.aloneSince });
			}
			continue;
		}
		if (stays) {
			// A 24/7 channel left alone: the helper stays, without the radio
			if (player) quietRadio(player);
			continue;
		}
		log.info(`Helper leaving channel ${connection.channelId}: ${plan.reason}`, { guild: connection.guildId });
		connection.disconnect();
	}
	for (const key of bareHelpers.keys()) {
		if (!seen.has(key)) bareHelpers.delete(key);
	}
}

/**
 * Guilds where the bot is seated in voice with no player and no connection
 * behind it: a restart while it was in a channel, or a session that dropped
 * under it. Nothing can play there, so these only ever wait out the limits.
 */
const orphans = new Map<string, { idleSince: number | null; aloneSince: number | null }>();

function sweepOrphans(client: CustomClient, now: number) {
	const seen = new Set<string>();
	for (const [guildId, guild] of client.guilds.cache) {
		if (!guild.members.me?.voice.channelId) continue;
		if (client.player.has(guildId) || getConnection(guildId)) continue;
		// 24/7 mode joins it again on this same sweep; leaving first would only flap
		if (staysInVoice(client, guildId)) continue;
		seen.add(guildId);
		const carried = orphans.get(guildId);
		const plan = planLeave(
			{
				busy: false,
				listeners: listenersIn(client, guildId),
				idleSince: carried?.idleSince ?? null,
				aloneSince: carried?.aloneSince ?? null,
			},
			limits(guildId),
			now,
		);
		if (plan.action === "wait") {
			orphans.set(guildId, { idleSince: plan.idleSince, aloneSince: plan.aloneSince });
			continue;
		}
		log.info("Leaving voice: seated with no player", { guild: guildId });
		orphans.delete(guildId);
		returnAfterLeave(guildId);
		guild.shard.send({
			op: 4,
			d: { guild_id: guildId, channel_id: null, self_mute: false, self_deaf: false },
		});
	}
	for (const guildId of orphans.keys()) {
		if (!seen.has(guildId)) orphans.delete(guildId);
	}
}

/**
 * Start the sweep. Safe to call once at boot and never think about again: the
 * players it walks are whatever is in `client.player` at the time, so there is
 * nothing to register or clean up when one comes or goes.
 */
export function startLeaveSweeper(
	client: CustomClient,
	intervalMs = SWEEP_INTERVAL_MS,
) {
	const timer = setInterval(() => {
		try {
			sweepLeave(client);
		} catch (error) {
			// A guild that throws must not take the sweep down with it, or one
			// bad player would keep the bot in every other channel forever.
			log.warn("Leave sweep failed", { error });
		}
	}, intervalMs);
	timer.unref?.();
	return timer;
}
