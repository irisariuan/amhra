import type { PendingRelease } from "./deploy";

/**
 * When the bot may restart itself into a new version.
 *
 * One process serves every server, so an upgrade restarts all of them at once.
 * What "per server" can mean is that every server gets a say: the upgrade waits
 * until none of them would notice. A server holds it while the bot is playing
 * or between songs there, while people are in the bot's voice channel with it,
 * or while it has a song scheduled. Everything else, such as a server where
 * the bot sits alone in a channel, does not.
 *
 * The decision is kept apart from the Discord client so it can be tested as a
 * table of situations, like the leave sweep's (voice/leavePlan.ts).
 */

/** What the bot is doing in one server, as the upgrade sweep reads it. */
export interface GuildActivity {
	guildId: string;
	/** Some queue is playing or waiting between songs, and not paused. */
	busy: boolean;
	/** People other than bots in the bot's voice channel, null when not seated. */
	listeners: number | null;
	/** A song is scheduled to play there later. */
	scheduled: boolean;
}

export type HoldReason = "playing" | "listening" | "scheduled";

export interface Hold {
	guildId: string;
	reason: HoldReason;
}

/** Why one server holds the upgrade, or null when it does not. */
export function holdFor(guild: GuildActivity): HoldReason | null {
	if (guild.busy) return "playing";
	if ((guild.listeners ?? 0) > 0) return "listening";
	if (guild.scheduled) return "scheduled";
	return null;
}

export interface UpgradeInput {
	/** Off unless the bot runs under the supervisor and the setting allows it. */
	enabled: boolean;
	pending: PendingRelease | null;
	/** The commit running now, when the supervisor has recorded one. */
	runningSha: string | null;
	guilds: GuildActivity[];
	/** When the sweep first saw every server quiet, or null. */
	quietSince: number | null;
	now: number;
	/**
	 * How long every server has to stay quiet before the restart. A song
	 * someone is about to queue lands in this window and resets it.
	 */
	settleMs: number;
}

export type UpgradePlan =
	| { action: "none"; reason: "disabled" | "nothing-pending" | "needs-admin" | "already-running" }
	| { action: "wait"; quietSince: number | null; holds: Hold[] }
	| { action: "apply"; release: PendingRelease };

export function planUpgrade(input: UpgradeInput): UpgradePlan {
	if (!input.enabled) return { action: "none", reason: "disabled" };
	const pending = input.pending;
	if (!pending) return { action: "none", reason: "nothing-pending" };
	if (pending.manualReason) return { action: "none", reason: "needs-admin" };
	if (input.runningSha !== null && pending.sha === input.runningSha) {
		return { action: "none", reason: "already-running" };
	}

	const holds: Hold[] = [];
	for (const guild of input.guilds) {
		const reason = holdFor(guild);
		if (reason) holds.push({ guildId: guild.guildId, reason });
	}
	if (holds.length > 0) return { action: "wait", quietSince: null, holds };

	const quietSince = input.quietSince ?? input.now;
	if (input.now - quietSince < input.settleMs) {
		return { action: "wait", quietSince, holds };
	}
	return { action: "apply", release: pending };
}
