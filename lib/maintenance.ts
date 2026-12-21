import { Locale, type SendableChannels } from "discord.js";
import { exitCleanly, supervised } from "./autoUpgrade";
import type { CustomClient } from "./custom";
import {
	type OneOffWindow,
	readDeployState,
	requestRestart,
	updateDeployState,
} from "./deploy";
import { languageText, parseLocale } from "./language";
import {
	type RepeatingWindow,
	type Window,
	nextWindow,
	planMaintenance,
	windowFromSettings,
} from "./maintenancePlan";
import { dcb, globalApp } from "./misc";
import { readSetting } from "./setting";

/**
 * Maintenance windows: the bot going offline on purpose to update, with
 * warning. The rules are in maintenancePlan.ts.
 *
 * A short while before a window, every server where the bot is in voice is
 * told, in the channel it was last used from (or the voice channel's chat).
 * At the start it says so again, asks the supervisor to update, and exits.
 * The supervisor stages and applies the newest release and keeps the bot off
 * until the window ends (scripts/deploy/run.ts).
 *
 * This is the way through for an update the quiet-servers rule keeps waiting
 * on: whatever is staged goes in, listened to or not. Only under the
 * supervisor, since nothing else would start the bot again.
 */

export const MAINTENANCE_SWEEP_MS = 30_000;

let warnedZone: string | undefined;

export function repeatingWindow(): RepeatingWindow | undefined {
	const window = windowFromSettings(readSetting());
	if (!window?.timezone) return window;
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: window.timezone });
	} catch {
		// A hand-edited setting the dashboard would have refused. Without
		// this every sweep would throw, one-off windows included.
		if (warnedZone !== window.timezone) {
			globalApp.warn(`MAINTENANCE_TIMEZONE "${window.timezone}" is not a time zone; the repeating window is off`);
			warnedZone = window.timezone;
		}
		return undefined;
	}
	return window;
}

export function currentWindow(
	now = Date.now(),
	handled?: ReadonlySet<number>,
	update?: boolean,
): Window | null {
	return nextWindow(readDeployState()?.maintenance, repeatingWindow(), now, handled, update);
}

/** A build that has run longer than this is taken to have died with its supervisor. */
const STAGING_STALE_MS = 60 * 60_000;

/** Whether going offline would put anything new in. */
export function hasUpdate(): boolean {
	const state = readDeployState();
	// The supervisor waits for a build under way before applying (run.ts).
	const started = state?.staging ? Date.parse(state.staging.startedAt) : Number.NaN;
	const building = Date.now() - started < STAGING_STALE_MS;
	return Boolean((state?.pending && !state.pending.manualReason) || building);
}

export function scheduleMaintenance(window: OneOffWindow) {
	updateDeployState((s) => ({ ...s, maintenance: window }));
}

export function cancelMaintenance(): OneOffWindow | null {
	let cancelled: OneOffWindow | null = null;
	updateDeployState((s) => {
		cancelled = s.maintenance ?? null;
		return { ...s, maintenance: undefined };
	});
	return cancelled;
}

/** Where to tell one server: its last-used channel, else the voice chat. */
function channelFor(client: CustomClient, guildId: string): SendableChannels | null {
	const used = client.player.get(guildId)?.channel;
	if (used?.isSendable()) return used;
	const voice = client.guilds.cache.get(guildId)?.members.me?.voice.channel;
	if (voice?.isSendable()) return voice;
	return null;
}

/** Servers worth telling: where the bot is in voice or has a queue. */
function audience(client: CustomClient): string[] {
	const ids = new Set(client.player.keys());
	for (const guild of client.guilds.cache.values()) {
		if (guild.members.me?.voice.channelId) ids.add(guild.id);
	}
	return [...ids];
}

async function tell(client: CustomClient, label: string, window: Window) {
	const minutes = Math.round((window.end - window.start) / 60_000);
	await Promise.all(
		audience(client).map(async (guildId) => {
			const channel = channelFor(client, guildId);
			if (!channel) return;
			const guild = client.guilds.cache.get(guildId);
			const language = parseLocale(guild?.preferredLocale ?? Locale.EnglishUS);
			const content = languageText(label, language, {
				start: `<t:${Math.floor(window.start / 1000)}:R>`,
				end: `<t:${Math.floor(window.end / 1000)}:t>`,
				minutes,
			});
			const reason = window.reason ? `\n> ${window.reason}` : "";
			await channel.send(content + reason).catch((error) => {
				globalApp.warn(`Could not announce maintenance in ${guildId}: ${error}`);
			});
		}),
	);
}

/**
 * Starts the sweep. Returns a function that stops it; `exit` is there for
 * tests.
 */
export function startMaintenance(
	client: CustomClient,
	exit: (code: number) => void = exitCleanly,
): () => void {
	const announced = new Set<number>();
	const handled = new Set<number>();
	let leaving = false;

	const sweep = async () => {
		if (leaving || !supervised()) return;
		const now = Date.now();
		const update = hasUpdate();
		const window = currentWindow(now, handled, update);
		const step = planMaintenance(window, now, update, announced, handled);
		switch (step.action) {
			case "none":
				return;
			case "announce":
				announced.add(step.window.start);
				dcb.log(`Maintenance at ${new Date(step.window.start).toISOString()}: telling servers`);
				await tell(client, "maintenance_soon", step.window);
				return;
			case "skip":
				handled.add(step.window.start);
				dcb.log("Maintenance window skipped: nothing new to put in");
				return;
			case "begin": {
				handled.add(step.window.start);
				// Already offline for it once and started again anyway: the
				// supervisor running is too old to keep the bot off. Going
				// down again would only repeat that every sweep.
				const state = readDeployState();
				// Ended early from the host (tools/maintenance.ts): the window
				// is over for this bot, though its time has not run out.
				const endedEarly = Date.parse(state?.maintenanceEndedEarly ?? "");
				if (endedEarly > now) {
					dcb.log("Maintenance window was ended early by an admin; staying online");
					return;
				}
				const until = Date.parse(state?.maintenanceUntil ?? "");
				if (until > now) {
					globalApp.warn("Started again inside a maintenance window; the supervisor needs a restart to keep it");
					return;
				}
				leaving = true;
				globalApp.important(
					`Going offline for maintenance until ${new Date(step.window.end).toISOString()}`,
				);
				await tell(client, "maintenance_now", step.window);
				updateDeployState((s) => ({
					...s,
					maintenanceUntil: new Date(step.window.end).toISOString(),
					// A one-off window is used up once it starts.
					maintenance: step.window.kind === "once" ? undefined : s.maintenance,
				}));
				// The supervisor decides what to apply once the bot is down.
				requestRestart();
				setTimeout(() => exit(0), 1000);
				return;
			}
		}
	};

	const timer = setInterval(() => {
		sweep().catch((error) => globalApp.err("Maintenance sweep failed:", error));
	}, MAINTENANCE_SWEEP_MS);
	return () => clearInterval(timer);
}
