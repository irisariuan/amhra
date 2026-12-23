import { type ChildProcess, spawn } from "node:child_process";
import { type LastCheck, readDeployState, updateDeployState } from "../../lib/deploy";
import { recordDeployEvent } from "../../lib/deployHistory";
import { versionLabel } from "../../lib/version";
import { applyHot, applyPending, recoverDist, rollBack } from "./apply";
import { SUPERVISOR_FILES, noteRunningBuild } from "./hot";
import { git, gitOk, killRunning, log, sleep } from "./shell";
import { stageLatest } from "./stage";
import { DashboardRunner, dashboardDir, recordDashboardCheckout } from "./dashboard";

/**
 * The supervisor: what launchd (or systemd) runs instead of the bot.
 *
 * It starts the bot, starts it again whenever it exits, and between the two
 * does the deploy work that must not happen while the bot runs:
 *
 * - Every AMHRA_CHECK_MINUTES (5 by default) it stages the newest release CI
 *   published, if this host has not seen it (stage.ts). An admin can ask for
 *   a check sooner from the dashboard (`checkRequested` in the state file).
 * - When the bot exits having asked for the staged release, it swaps it in
 *   (apply.ts) and starts the new version.
 * - When the bot asks for a release that only replaces modules, it puts the
 *   files in place while the bot runs (apply.ts, lib/hotUpgrade.ts).
 * - When the bot exits for a maintenance window (lib/maintenance.ts), it
 *   stages and applies the newest release and keeps the bot off until the
 *   window ends.
 * - When a new version exits on its own twice within PROBATION_MS of
 *   starting, it puts the old version back and marks the release failed.
 * - With AMHRA_DASHBOARD_DIR set, it runs the dashboard too and keeps it on
 *   the dashboard's newest release (dashboard.ts).
 *
 * Run it from the live checkout:
 *
 *     bun scripts/deploy/run.ts
 *
 * AMHRA_START is the command that starts the bot, `bun dist/index.js --prod`
 * unless set. docs/DEPLOY.md has the launchd and systemd files.
 */

const PROBATION_MS = 2 * 60 * 1000;
const STRIKES = 2;
const live = process.cwd();
const startCommand = (process.env.AMHRA_START ?? "bun dist/index.js --prod")
	.split(" ")
	.filter(Boolean);
const checkMs = Number(process.env.AMHRA_CHECK_MINUTES ?? 5) * 60 * 1000;
/** How often the state file is read for a check the dashboard asked for. */
const CHECK_REQUEST_POLL_MS = 5_000;
/** How often it is read for a release the bot wants put in without a restart. */
const HOT_REQUEST_POLL_MS = 1_000;

/**
 * Staging and applying both work in the staging clone, so one waits for the
 * other. A chain of promises is all the lock this needs.
 */
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(work: () => Promise<T>): Promise<T> {
	const next = queue.then(work, work);
	queue = next.catch(() => undefined);
	return next;
}

/**
 * The dashboard's own queue: it shares no files with the bot's staging clone
 * or live tree, so its build never holds up the bot's apply or rollback.
 */
let dashQueue: Promise<unknown> = Promise.resolve();
function dashExclusive<T>(work: () => Promise<T>): Promise<T> {
	const next = dashQueue.then(work, work);
	dashQueue = next.catch(() => undefined);
	return next;
}

let child: ChildProcess | null = null;
let stopping = false;
let dashboard: DashboardRunner | null = null;

/**
 * Exits, taking the dashboard down first so its port is free for the next
 * supervisor. A dashboard install or build still going is ended last, with no
 * await before the exit, so its failure is never recorded against the release.
 */
async function exit(code: number): Promise<never> {
	await dashboard?.stop().catch(() => undefined);
	killRunning();
	process.exit(code);
}

function startBot(): Promise<number | null> {
	return new Promise((resolve) => {
		const [command, ...args] = startCommand;
		child = spawn(command, args, {
			cwd: live,
			stdio: "inherit",
			env: { ...process.env, AMHRA_SUPERVISED: "1" },
		});
		child.on("error", (error) => {
			log(`Could not start the bot: ${error.message}`);
			child = null;
			resolve(null);
		});
		child.on("exit", (code, signal) => {
			log(`The bot exited (${signal ?? code})`);
			child = null;
			resolve(code);
		});
	});
}

/** When the maintenance window the bot went offline for ends, if it has not. */
function maintenanceEnd(): number | null {
	const until = readDeployState()?.maintenanceUntil;
	const end = until ? Date.parse(until) : Number.NaN;
	if (Number.isNaN(end) || end <= Date.now()) return null;
	return end;
}

async function main() {
	// The first run under the supervisor: what is checked out is what runs.
	if (!readDeployState()?.applied) {
		const sha = await git(live, "rev-parse", "HEAD");
		updateDeployState((s) => ({ ...s, applied: { sha, appliedAt: new Date().toISOString() } }));
	}

	// The one before this may have been cut off in the middle of a swap.
	try {
		recoverDist(live);
	} catch (error) {
		log(`Could not put the compiled code back: ${(error as Error).message}`);
	}

	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
		process.on(signal, () => {
			stopping = true;
			if (child) child.kill(signal);
			// Let an apply or rollback in progress finish, so the tree is whole.
			else void exclusive(async () => exit(0));
		});
	}

	const dashboardLive = dashboardDir();
	if (dashboardLive) {
		await recordDashboardCheckout(dashboardLive);
		dashboard = new DashboardRunner(dashboardLive, dashExclusive);
		dashboard.start();
		log(`Running the dashboard in ${dashboardLive}`);
	}

	// One check at a time: asks while one is queued or running join it.
	let inFlight: Promise<void> | null = null;
	let dashInFlight: Promise<void> | null = null;
	const checkBot = () =>
		(inFlight ??= exclusive(() => stageLatest(live))
			.then((result) => {
				// Kept for the dashboard, so "is it checking at all?" has an answer.
				const lastCheck: LastCheck = { at: new Date().toISOString(), outcome: result.outcome };
				if ("sha" in result && result.sha) lastCheck.sha = result.sha;
				if (result.outcome === "unreachable") lastCheck.error = result.error.slice(0, 300);
				updateDeployState((s) => ({ ...s, lastCheck }));
			})
			.catch((e) => log(`Staging threw: ${e}`))
			.finally(() => {
				inFlight = null;
			}));
	const check = () =>
		checkBot()
			// The dashboard after the bot, in its own queue and with its own
			// in-flight check, so an ask while the dashboard builds still checks the bot.
			.then(() =>
				(dashInFlight ??= (dashboard?.update() ?? Promise.resolve())
					.catch((e) => log(`Dashboard update threw: ${e}`))
					.finally(() => {
						dashInFlight = null;
					})),
			);
	void check();
	setInterval(check, checkMs);
	// A check asked for from the dashboard. Cleared before it runs, so a
	// second ask while this one builds joins it, not a loop.
	setInterval(() => {
		if (!readDeployState()?.checkRequested) return;
		updateDeployState((s) => ({ ...s, checkRequested: undefined }));
		log("Checking for a release now, as asked from the dashboard");
		void check();
	}, CHECK_REQUEST_POLL_MS);

	/**
	 * The release on probation, and how many times it has fallen over. `since`
	 * is when it went into a bot that was already running, if it did.
	 */
	let probation: { sha: string; strikes: number; since?: number } | null = null;
	// Handed over by the supervisor before this one, which exited after an apply.
	const handedOver = readDeployState()?.probation;
	if (handedOver) {
		probation = { sha: handedOver, strikes: 0 };
		updateDeployState((s) => ({ ...s, probation: undefined }));
	}
	let backoffMs = 5_000;

	// The bot asking for a release's files to be put in place while it runs.
	// In the queue, as staging may be building the next one in that folder.
	let hotQueued = false;
	let hotSwap: Promise<string | null> | null = null;
	setInterval(() => {
		if (hotQueued || !child || !readDeployState()?.hotRequested) return;
		hotQueued = true;
		void exclusive(async () => {
			// The bot that asked may be gone by now: its request went with it.
			if (!child) return;
			hotSwap = applyHot(live);
			const sha = await hotSwap;
			if (sha) probation = { sha, strikes: 0, since: Date.now() };
		})
			.catch((e) => log(`Applying without a restart threw: ${e}`))
			.finally(() => {
				hotSwap = null;
				hotQueued = false;
			});
	}, HOT_REQUEST_POLL_MS);

	while (!stopping) {
		// A maintenance window: the bot went offline for it on purpose. Get
		// the newest release in now, while nobody is listening anyway.
		const offlineUntil = maintenanceEnd();
		if (offlineUntil) {
			log(`Maintenance: offline until ${new Date(offlineUntil).toISOString()}`);
			// Only the bot's stage is waited for; the dashboard's build runs after it.
			void check();
			await checkBot();
			const staged = readDeployState()?.pending;
			if (staged && !staged.manualReason) {
				updateDeployState((s) => ({ ...s, applyRequested: true }));
			}
		}
		const asked = readDeployState()?.applyRequested;
		if (asked === true) {
			const sha = await exclusive(() => applyPending(live));
			if (sha) probation = { sha, strikes: 0 };
			// This process still runs the old supervisor. When the release
			// changed it, exit so the new one starts: launchd or systemd starts
			// it, or in a terminal the launcher does (launch() below). The
			// probation goes with it in the state file.
			const before = readDeployState()?.previous?.sha;
			const changed = sha && before && !(await gitOk(live, "diff", "--quiet", before, sha, "--", ...SUPERVISOR_FILES));
			// In the queue, so no check starts staging between here and the exit.
			if (changed) {
				await exclusive(async () => {
					updateDeployState((s) => ({ ...s, probation: sha }));
					log("The supervisor changed; exiting so the new one starts");
					if (process.env[LAUNCHER_ENV] === "1") {
						// Started from a terminal: the launcher above us starts the
						// new one in this same terminal. Free the dashboard's port first.
						await dashInFlight?.catch(() => undefined);
						await dashboard?.stop().catch(() => undefined);
						await exit(RESTART_CODE);
					}
					await exit(0);
				});
			}
		} else if (asked === false) {
			log("Restarting in place, as asked");
			updateDeployState((s) => ({ ...s, applyRequested: undefined }));
			recordDeployEvent({ kind: "restarted", sha: readDeployState()?.applied?.sha });
		}
		if (stopping) break;
		if (offlineUntil) {
			// Read again each time round: `bun tools/maintenance.ts end`
			// clears it (or an admin edits the file), which ends the window early.
			let until: number | null = offlineUntil;
			while (!stopping && until !== null) {
				await sleep(Math.min(10_000, until - Date.now()));
				until = maintenanceEnd();
			}
			updateDeployState((s) => ({ ...s, maintenanceUntil: undefined }));
			log("Maintenance over");
			if (stopping) break;
		}

		// What the bot before this one asked for ends with it. Files being
		// swapped right now are waited for, so this one starts on a whole tree.
		if (readDeployState()?.hotRequested) updateDeployState((s) => ({ ...s, hotRequested: undefined }));
		await (hotSwap as Promise<unknown> | null)?.catch(() => undefined);

		const startedAt = Date.now();
		noteRunningBuild(live);
		await startBot();
		if (stopping) break;
		const upFor = Date.now() - startedAt;
		const requested = readDeployState()?.applyRequested !== undefined;

		if (probation && Date.now() - Math.max(startedAt, probation.since ?? 0) >= PROBATION_MS) probation = null;
		if (probation && !requested) {
			probation.strikes += 1;
			log(`${versionLabel(probation.sha)} fell over ${probation.strikes} time(s) after starting`);
			if (probation.strikes >= STRIKES) {
				const broken = probation.sha;
				if (!(await exclusive(() => rollBack(live)))) {
					// Leave a trace: the broken release is still the one running.
					updateDeployState((s) => ({
						...s,
						failed: { sha: broken, failedAt: new Date().toISOString(), step: "rollback" },
					}));
					recordDeployEvent({ kind: "rollback-failed", sha: broken, step: "rollback" });
				}
				probation = null;
			}
		}

		if (requested) {
			backoffMs = 5_000;
			continue;
		}
		// A crash: wait a little, and longer each time it keeps crashing.
		backoffMs = upFor > PROBATION_MS ? 5_000 : Math.min(backoffMs * 2, 60_000);
		await sleep(backoffMs);
	}
	// A swap going on right now ends first, so the tree is whole.
	await (hotSwap as Promise<unknown> | null)?.catch(() => undefined);
	await exit(0);
}

/**
 * Set on the supervisor the launcher starts, so it knows to exit with
 * RESTART_CODE (and not start a launcher of its own).
 */
const LAUNCHER_ENV = "AMHRA_LAUNCHER";
/** "Start me again": the supervisor's exit code when a release changed it. */
const RESTART_CODE = 75;

/** Run by systemd (INVOCATION_ID) or by launchd as the amhra job. */
function underServiceManager(env: NodeJS.ProcessEnv): boolean {
	if (env.INVOCATION_ID) return true;
	// macOS terminals set XPC_SERVICE_NAME too ("0", or "application.…" for
	// Terminal and iTerm), so only a job label counts as launchd.
	const xpc = env.XPC_SERVICE_NAME;
	return Boolean(xpc && xpc !== "0" && !xpc.startsWith("application."));
}

/**
 * Whether this process should be the launcher. In a terminal (or anywhere no
 * service manager would start the supervisor again) it is, so a supervisor
 * that exits to upgrade itself comes back in the same terminal, with the same
 * output and the same Ctrl-C, instead of detaching into the background.
 * AMHRA_LAUNCHER=0 turns it off.
 */
export function shouldLaunch(env = process.env, terminal = Boolean(process.stdin.isTTY || process.stdout.isTTY)): boolean {
	if (env[LAUNCHER_ENV] !== undefined) return false;
	return terminal || !underServiceManager(env);
}

/**
 * The launcher: a small loop that runs the supervisor as its child, in this
 * process group and on this terminal, and runs it again when it exits with
 * RESTART_CODE. Each run reads run.ts from disk afresh, so it is always the
 * newest supervisor; only this loop stays as it was when the terminal
 * started it.
 *
 *   terminal ── launcher ── supervisor ── bot
 *                    └── (supervisor exits 75) ── new supervisor ── bot
 */
async function launch(): Promise<never> {
	let stopping = false;
	let current: ChildProcess | null = null;
	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
		process.on(signal, () => {
			stopping = true;
			// Ctrl-C already reached the supervisor (same process group); a
			// `kill` or a closed terminal only reaches us, so pass it on.
			current?.kill(signal);
		});
	}
	while (true) {
		const code = await new Promise<number | null>((resolve) => {
			const child = spawn(process.execPath, process.argv.slice(1), {
				cwd: live,
				stdio: "inherit",
				env: { ...process.env, [LAUNCHER_ENV]: "1" },
			});
			current = child;
			child.on("error", (error) => {
				log(`Could not start the supervisor: ${error.message}`);
				resolve(1);
			});
			child.on("exit", (code, signal) => {
				if (code !== RESTART_CODE) log(`The supervisor exited (${signal ?? code})`);
				resolve(code);
			});
		});
		current = null;
		if (stopping || code !== RESTART_CODE) {
			// Not started again after a crash, as before the launcher: a bot
			// the dead supervisor left running would get a twin.
			process.exit(code ?? 1);
		}
		log("Starting the new supervisor in this terminal");
	}
}

if (require.main === module) {
	if (shouldLaunch()) void launch();
	else void main();
}
