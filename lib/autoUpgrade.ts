import type { CustomClient } from "./custom";
import { readDeployState, requestApply, requestRestart } from "./deploy";
import { behindItsFiles, hotUpgradeDue, noteRunning, tryHotUpgrade } from "./hotUpgrade";
import { logger } from "./log/logger";
import { sweepNativeUpgrade } from "./nativeUpgrade";
import { readSetting } from "./setting";
import { versionLabel } from "./version";
import {
	type GuildActivity,
	type Hold,
	type UpgradePlan,
	planUpgrade,
} from "./upgradePlan";
import { listenersIn } from "./voice/leave";
import { extraQueues } from "./voice/queues";
import { guildHasSchedule } from "./voice/schedule";
import { helperPlayers } from "./fleet/players";
import { sweepFleetUpgrade } from "./fleet/fleet";
import { helperIdle } from "./voice/alwaysOn";

const log = logger("update");

/**
 * The bot restarting itself into a new release once nobody would notice.
 *
 * The supervisor (scripts/deploy/run.ts) builds each release CI publishes and
 * records it as pending. This sweep looks at every server, and once none of
 * them has been playing, listening or waiting on a schedule for `SETTLE_MS`, it
 * asks for the release to be applied and exits. The supervisor swaps it in
 * while nothing runs. The rules are in upgradePlan.ts.
 *
 * A release that only changed code which can be replaced in the running bot does
 * not wait for that, or restart anything: hotUpgrade.ts takes it in at once.
 *
 * It only runs under the supervisor (which sets AMHRA_SUPERVISED): exiting is
 * how the bot asks for the swap, and without a supervisor nothing would start
 * it again. `AUTO_UPGRADE: false` in data/setting.json turns it off, leaving
 * the dashboard's Apply update as the only way a release goes live.
 */
export const UPGRADE_SWEEP_MS = 30_000;
/** Two sweeps of quiet, so a /play typed during the first one still counts. */
export const SETTLE_MS = 60_000;

export function supervised(): boolean {
	return process.env.AMHRA_SUPERVISED === "1";
}

export function autoUpgradeEnabled(): boolean {
	return supervised() && readSetting().AUTO_UPGRADE !== false;
}

/** Reads what the bot is doing in every server it is in. */
export function guildActivity(client: CustomClient): GuildActivity[] {
	const activity: GuildActivity[] = [];
	for (const guildId of client.guilds.cache.keys()) {
		const player = client.player.get(guildId);
		// Helpers' players too: a full upgrade restarts them along with the bot.
		const helpers = [...helperPlayers.values()].filter((helper) => helper.guildId === guildId);
		const queues = [...(player ? [player] : []), ...helpers].flatMap((first) => [
			first,
			...extraQueues(first.voiceKey),
		]);
		activity.push({
			guildId,
			busy: queues.some(
				(queue) => !queue.isPaused && (queue.isPlaying || queue.wait !== null),
			),
			listeners: listenersIn(client, guildId),
			scheduled: guildHasSchedule(guildId),
		});
	}
	return activity;
}

function describe(holds: Hold[]): string {
	const counts = new Map<string, number>();
	for (const { reason } of holds) counts.set(reason, (counts.get(reason) ?? 0) + 1);
	return [...counts].map(([reason, n]) => `${n} ${reason}`).join(", ");
}

/**
 * Exits the way SIGINT does: streams, the sidecar and the intent server are
 * stopped first. `process.exit` alone skips the `beforeExit` hook that would.
 * Imported late so tests that never exit don't load the voice stack.
 */
export function exitCleanly(code: number) {
	void import("./voice/stream.js")
		.then(({ closeAllStreams }) => closeAllStreams())
		.catch(() => {})
		.finally(() => process.exit(code));
}

/**
 * Starts the sweep. Returns a function that stops it, for tests. `exit` is
 * there for the same reason.
 */
export function startAutoUpgrade(
	client: CustomClient,
	exit: (code: number) => void = exitCleanly,
): () => void {
	let quietSince: number | null = null;
	let lastNote = "";
	let leaving = false;
	noteRunning();

	const sweep = () => {
		if (leaving) return;
		// The Rust binary moves on per server, without waiting for quiet.
		if (supervised()) {
			void sweepNativeUpgrade();
			// The helpers' process moves on once none of them is playing.
			sweepFleetUpgrade((guildId, channelId) => helperIdle(client, guildId, channelId));
		}
		if (autoUpgradeEnabled() && hotUpgradeDue()) {
			quietSince = null;
			void tryHotUpgrade();
			return;
		}
		// Only a restart puts the new files to use: once every server is quiet, as for a release.
		const behind = behindItsFiles();
		let plan: UpgradePlan;
		try {
			plan = planUpgrade({
				enabled: autoUpgradeEnabled(),
				pending: behind ? { sha: "restart", subject: "", builtAt: "" } : (readDeployState()?.pending ?? null),
				runningSha: readDeployState()?.applied?.sha ?? null,
				guilds: guildActivity(client),
				quietSince,
				now: Date.now(),
				settleMs: SETTLE_MS,
			});
		} catch (error) {
			// A bad sweep must never take the bot down with it.
			log.error("Upgrade sweep failed", { error });
			return;
		}

		if (plan.action === "none") {
			quietSince = null;
			if (plan.reason === "needs-admin") {
				const pending = readDeployState()?.pending;
				const note = `needs-admin ${pending?.sha}`;
				if (note !== lastNote) {
					log.warn(`Version ${versionLabel(pending?.sha, pending?.tag)} is staged but needs an admin: ${pending?.manualReason}. Apply it from the dashboard's Overview.`);
					lastNote = note;
				}
			}
			return;
		}
		if (plan.action === "wait") {
			quietSince = plan.quietSince;
			const note = plan.holds.length ? describe(plan.holds) : "settling";
			if (note !== lastNote) {
				log.info(plan.holds.length
						? `New version waiting for servers to finish: ${note}`
						: "Every server is quiet; upgrading in a minute unless that changes");
				lastNote = note;
			}
			return;
		}

		if (behind) {
			requestRestart();
			leaving = true;
			log.info("Restarting into the version already in place while no server is listening");
			setTimeout(() => exit(0), 1000);
			return;
		}
		const applied = requestApply();
		if (!applied) return;
		leaving = true;
		log.info(`Upgrading to ${versionLabel(applied.sha, applied.tag)} (${applied.subject}) while no server is listening`);
		// Long enough for the log write to leave the process.
		setTimeout(() => exit(0), 1000);
	};

	const timer = setInterval(sweep, UPGRADE_SWEEP_MS);
	return () => clearInterval(timer);
}
