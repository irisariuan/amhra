import { type DeployState, standingFailure } from "../deploy";
import type { RepeatingWindow } from "../maintenancePlan";
import type { HoldReason } from "../upgradePlan";

/**
 * The pure half of the admin overview (status.ts): counts and flags worked
 * out from plain data, so they can be tested without Discord.
 */

/** One server as the overview lists it. */
export interface ServerStatus {
	id: string;
	name: string;
	iconUrl: string | null;
	members: number | null;
	/** The bot's voice channel there, or null when it is not in voice. */
	voiceChannel: string | null;
	/** People (not bots) in that channel, null when not in voice. */
	listeners: number | null;
	playing: boolean;
	paused: boolean;
	nowPlaying: string | null;
	/** That song's link, for its title */
	nowPlayingUrl: string | null;
	queued: number;
	queues: number;
	scheduled: boolean;
	/** Why this server holds an upgrade back, or null. */
	hold: HoldReason | null;
	/** Still on an older Rust voice build while it moves over. */
	onOldVoiceBuild: boolean;
}

export interface StatusInput {
	now: number;
	servers: ServerStatus[];
	deploy: DeployState | null;
	supervised: boolean;
	autoUpgrade: boolean;
	hasUpdate: boolean;
	/** The pending release can go in right now without a restart (lib/hotUpgrade.ts). */
	withoutRestart: boolean;
	nextWindow: { start: number; end: number; kind: "once" | "repeating"; reason?: string; onlyWithUpdate: boolean } | null;
	repeating: RepeatingWindow | undefined;
	/** The last 24 hours' count (lib/log/logger.ts troubleSince) */
	trouble: { errors: number; warnings: number };
}

/** Counts and flags worked out from the raw parts. */
export function summariseStatus(input: StatusInput) {
	const { servers, deploy } = input;
	const holds = { playing: 0, listening: 0, scheduled: 0 };
	for (const server of servers) if (server.hold) holds[server.hold]++;

	const pending = deploy?.pending ?? null;
	const window = input.nextWindow;
	return {
		activity: {
			servers: servers.length,
			inVoice: servers.filter((s) => s.voiceChannel !== null).length,
			playing: servers.filter((s) => s.playing && !s.paused).length,
			listeners: servers.reduce((n, s) => n + (s.listeners ?? 0), 0),
			queued: servers.reduce((n, s) => n + s.queued, 0),
			scheduled: servers.filter((s) => s.scheduled).length,
		},
		upgrade: {
			pending,
			/** What the upgrade is waiting on, by reason. Empty when nothing holds it. */
			holds,
			/** Whether the bot will put `pending` in on its own once servers are quiet. */
			automatic: input.autoUpgrade && Boolean(pending) && !pending?.manualReason,
			/** Whether applying `pending` now would cut nobody off. */
			withoutRestart: Boolean(pending) && input.withoutRestart,
			staging: deploy?.staging ?? null,
			failed: standingFailure(deploy),
			nativeStaged: deploy?.nativeStaged ?? null,
			serversOnOldVoiceBuild: servers.filter((s) => s.onOldVoiceBuild).length,
		},
		maintenance: {
			next: window
				? {
						start: new Date(window.start).toISOString(),
						end: new Date(window.end).toISOString(),
						kind: window.kind,
						reason: window.reason ?? null,
						/** A repeating window with nothing to put in is skipped. */
						willSkip: window.onlyWithUpdate && !input.hasUpdate,
						/** The window has begun; the bot goes offline within the next sweep. */
						underway: window.start <= input.now,
					}
				: null,
			repeating: input.repeating ?? null,
			oneOff: deploy?.maintenance ?? null,
			offlineUntil: deploy?.maintenanceUntil && Date.parse(deploy.maintenanceUntil) > input.now ? deploy.maintenanceUntil : null,
			/** Maintenance only works under the supervisor, which starts the bot again. */
			available: input.supervised,
		},
		logs: { errors24h: input.trouble.errors, warnings24h: input.trouble.warnings },
	};
}
