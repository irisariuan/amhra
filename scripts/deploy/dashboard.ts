import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type DashboardDeployState,
	type LastCheck,
	readDeployState,
	updateDeployState,
} from "../../lib/deploy";
import { recordDeployEvent } from "../../lib/deployHistory";
import { versionLabel } from "../../lib/version";
import {
	type ReleaseManifest,
	type StageDecision,
	latestRelease,
	readManifest,
} from "./releases";
import { StepError, asideNote, copy, deployHome, fastForward, git, gitOk, log, move, run, sleep } from "./shell";

/**
 * The dashboard's half of the supervisor: it runs the dashboard (a Next.js
 * app) beside the bot, and keeps it on the newest release the dashboard's CI
 * published.
 *
 * Off unless AMHRA_DASHBOARD_DIR names the dashboard's live checkout. Then:
 *
 * - The dashboard is started with AMHRA_DASHBOARD_START (`bun run start`
 *   unless set) in that directory, and started again whenever it exits.
 * - Every check (and "Check now"), the newest release is built in a staging
 *   clone, with the live checkout's .env files copied in. A build that fails
 *   three times (or once, for a reason other than install or build) is
 *   recorded and not tried again.
 * - A built release goes in at once: nobody is "listening" to a dashboard,
 *   and the swap takes it offline for a few seconds. The dashboard is
 *   stopped, its build output (.next, node_modules) is swapped for the new
 *   one, the checkout fast-forwards, and it starts again.
 * - A new version that exits twice within two minutes of starting is rolled
 *   back to the build kept from before, and marked failed.
 *
 * Set AMHRA_DASHBOARD_UPDATE=0 to have it run the dashboard but never update.
 */

const PROBATION_MS = 2 * 60 * 1000;
const STRIKES = 2;
/** Tries at installing and building a release before it is marked failed. */
const STAGE_TRIES = 3;
/** Build output, relative to the checkout. */
const BUILT = [".next", "node_modules"];

export function dashboardDir(): string | null {
	return process.env.AMHRA_DASHBOARD_DIR || null;
}

export function dashboardRepoName(): string {
	return process.env.AMHRA_DASHBOARD_REPO ?? "irisariuan/amhraDashboard";
}

export function dashboardStagingDir(): string {
	return join(deployHome(), "dashboard-staging");
}

export function dashboardBackupDir(): string {
	return join(deployHome(), "dashboard-previous");
}

/** The running dashboard's pid (and process group), for killLeftover(). */
function dashboardPidFile() {
	return join(deployHome(), "dashboard.pid");
}

function dashState(): DashboardDeployState {
	return readDeployState()?.dashboard ?? {};
}

function updateDash(change: (d: DashboardDeployState) => DashboardDeployState) {
	updateDeployState((s) => ({ ...s, dashboard: change(s.dashboard ?? {}) }));
}

/** Whether a dashboard release is new to this host. */
export function decideDashboard(
	state: DashboardDeployState | undefined,
	manifest: ReleaseManifest,
): StageDecision {
	if (state?.applied?.sha === manifest.sha) return { stage: false, reason: "running" };
	if (state?.failed?.sha === manifest.sha) return { stage: false, reason: "failed" };
	return { stage: true };
}

const BOT_SECRETS = ["TOKEN", "TESTING_TOKEN", "OAUTH_TOKEN", "DATABASE_URL", "AMHRA_GITHUB_TOKEN"];
/** What the dashboard needs even if the bot's .env sets it. */
const DASHBOARD_KEEPS = new Set(["PATH", "HOME", "NODE_ENV", "PORT"]);

/**
 * The bot's secrets, and every other name its .env files set (Bun loads them
 * into the supervisor), unset: spread over process.env for the dashboard's
 * build and server. Spawn drops names whose value is undefined.
 */
export function scrubbedEnv(botDir = process.cwd()): NodeJS.ProcessEnv {
	const names = new Set(BOT_SECRETS);
	for (const file of readdirSync(botDir)) {
		if (!/^\.env(\..+)?$/.test(file)) continue;
		for (const line of readFileSync(join(botDir, file), "utf8").split("\n")) {
			const name = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
			if (name) names.add(name);
		}
	}
	for (const name of DASHBOARD_KEEPS) names.delete(name);
	return Object.fromEntries([...names].map((name) => [name, undefined]));
}

/** Whether a staging failure marks the release failed for good. */
export function stageFailedForGood(step: string, tries: number): boolean {
	if (step === "clone" || step === "fetch") return false;
	if (step === "install" || step === "build") return tries >= STAGE_TRIES;
	return true;
}

/** The live checkout's .env files, which the build needs and git ignores. */
function copyEnvFiles(live: string, staging: string) {
	for (const name of readdirSync(live)) {
		if (/^\.env(\..+)?$/.test(name)) copyFileSync(join(live, name), join(staging, name));
	}
}

export type DashboardStageResult =
	| { outcome: "none" | "running" | "failed"; sha?: string }
	| { outcome: "built"; sha: string; subject: string; tag: string }
	| { outcome: "unreachable"; error: string };

/** Builds the newest dashboard release in staging. Never throws. */
export async function stageDashboard(live: string): Promise<DashboardStageResult> {
	let manifest: ReleaseManifest;
	try {
		const release = await latestRelease(dashboardRepoName());
		if (!release) return { outcome: "none" };
		manifest = await readManifest(release);
	} catch (error) {
		log(`Dashboard: could not read the latest release: ${(error as Error).message}`);
		return { outcome: "unreachable", error: String((error as Error)?.message ?? error) };
	}
	const decision = decideDashboard(dashState(), manifest);
	if (!decision.stage) return { outcome: decision.reason === "failed" ? "failed" : "running", sha: manifest.sha };

	const dir = dashboardStagingDir();
	log(`Dashboard: staging ${versionLabel(manifest.sha, manifest.tag)}: ${manifest.subject}`);
	updateDash((d) => ({ ...d, staging: { sha: manifest.sha, tag: manifest.tag, startedAt: new Date().toISOString() } }));
	try {
		if (!existsSync(join(dir, ".git"))) {
			rmSync(dir, { recursive: true, force: true });
			mkdirSync(dir, { recursive: true });
			await run("clone", "git", ["clone", "--quiet", `https://github.com/${dashboardRepoName()}.git`, dir], dir, scrubbedEnv());
		}
		await run("fetch", "git", ["fetch", "--quiet", "origin", "main"], dir, scrubbedEnv());
		if (!(await gitOk(dir, "merge-base", "--is-ancestor", manifest.sha, "origin/main"))) {
			throw new StepError("verify", `${manifest.sha} is not on main`);
		}
		const liveSha = await git(live, "rev-parse", "HEAD").catch(() => null);
		if (liveSha && (await gitOk(dir, "cat-file", "-e", `${liveSha}^{commit}`))) {
			if (!(await gitOk(dir, "merge-base", "--is-ancestor", liveSha, manifest.sha))) {
				throw new StepError("verify", `${manifest.sha} is not newer than ${liveSha}`);
			}
		}
		await run("checkout", "git", ["-c", "advice.detachedHead=false", "checkout", "--quiet", "--force", "--detach", manifest.sha], dir);
		await run("clean", "git", ["clean", "-ffdxq", "-e", "node_modules", "-e", ".next/cache"], dir);
		copyEnvFiles(live, dir);
		await run("install", "bun", ["install", "--frozen-lockfile"], dir, scrubbedEnv());
		await run("build", "bun", ["run", "build"], dir, {
			...scrubbedEnv(),
			NEXT_TELEMETRY_DISABLED: "1",
			AMHRA_BUILD_SHA: manifest.sha,
		});
		updateDash((d) => ({ ...d, staging: undefined, attempts: undefined }));
		recordDeployEvent({ part: "dashboard", kind: "staged", sha: manifest.sha, tag: manifest.tag, subject: manifest.subject });
		return { outcome: "built", sha: manifest.sha, subject: manifest.subject, tag: manifest.tag };
	} catch (error) {
		const step = error instanceof StepError ? error.step : "stage";
		const message = String((error as Error)?.message ?? error);
		log(`Dashboard: staging ${versionLabel(manifest.sha, manifest.tag)} failed at ${step}: ${message}`);
		const before = dashState().attempts;
		const counted = step === "install" || step === "build";
		const tries = (before?.sha === manifest.sha ? before.n : 0) + (counted ? 1 : 0);
		const transient = !stageFailedForGood(step, tries);
		updateDash((d) => ({
			...d,
			staging: undefined,
			attempts: { sha: manifest.sha, n: tries },
			...(transient ? {} : { failed: { sha: manifest.sha, failedAt: new Date().toISOString(), step } }),
		}));
		if (!transient) {
			recordDeployEvent({
				part: "dashboard",
				kind: "stage-failed",
				sha: manifest.sha,
				tag: manifest.tag,
				subject: manifest.subject,
				step,
				detail: message.slice(0, 300),
			});
		}
		return { outcome: "failed", sha: manifest.sha };
	}
}

/**
 * Swaps the staged build into `live`. The dashboard must be stopped. Returns
 * the commit now live, or null when nothing changed. Never throws.
 */
export async function applyDashboard(
	live: string,
	release: { sha: string; tag?: string; subject?: string },
): Promise<string | null> {
	const staging = dashboardStagingDir();
	const backup = dashboardBackupDir();
	let before: string;
	let swapped = false;
	let aside: string[] = [];
	try {
		before = await git(live, "rev-parse", "HEAD");
	} catch (error) {
		log(`Dashboard: ${live} is not a git checkout: ${(error as Error).message}`);
		return null;
	}
	try {
		const staged = await git(staging, "rev-parse", "HEAD");
		if (staged !== release.sha) throw new StepError("apply", `staging holds ${staged}, not ${release.sha}`);
		await run("apply", "git", ["fetch", "--quiet", staging, release.sha], live);
		if (!(await gitOk(live, "merge-base", "--is-ancestor", "HEAD", release.sha))) {
			throw new StepError("apply", "the live checkout has commits the release does not");
		}
		rmSync(backup, { recursive: true, force: true });
		mkdirSync(backup, { recursive: true });
		for (const name of BUILT) move(join(live, name), join(backup, name));
		swapped = true;
		for (const name of BUILT) move(join(staging, name), join(live, name));
		aside = await fastForward(live, release.sha);
	} catch (error) {
		const step = error instanceof StepError ? error.step : "apply";
		const message = String((error as Error)?.message ?? error);
		log(`Dashboard: applying ${versionLabel(release.sha, release.tag)} failed: ${message}`);
		if (swapped) for (const name of BUILT) copy(join(backup, name), join(live, name));
		updateDash((d) => ({ ...d, failed: { sha: release.sha, failedAt: new Date().toISOString(), step } }));
		recordDeployEvent({ part: "dashboard", kind: "apply-failed", sha: release.sha, tag: release.tag, step, detail: message.slice(0, 300) });
		return null;
	}
	updateDash((d) => ({
		...d,
		applied: { sha: release.sha, appliedAt: new Date().toISOString() },
		previous: { sha: before },
	}));
	recordDeployEvent({ part: "dashboard", kind: "applied", sha: release.sha, from: before, tag: release.tag, subject: release.subject, ...asideNote(aside) });
	log(`Dashboard: applied ${versionLabel(release.sha, release.tag)}, was ${versionLabel(before)}`);
	return release.sha;
}

/**
 * Puts back the dashboard that ran before the last apply, if `broken` is still
 * the one applied (a newer apply may have replaced it). Never throws.
 */
export async function rollBackDashboard(live: string, broken: string): Promise<boolean> {
	const d = dashState();
	const previous = d.previous?.sha;
	if (d.applied?.sha !== broken) return true;
	if (!previous || !existsSync(dashboardBackupDir())) {
		log("Dashboard: nothing to roll back to");
		return false;
	}
	try {
		await run("rollback", "git", ["reset", "--quiet", "--keep", previous], live);
		for (const name of BUILT) copy(join(dashboardBackupDir(), name), join(live, name));
	} catch (error) {
		log(`Dashboard: rolling back failed: ${(error as Error).message}`);
		return false;
	}
	updateDash((s) => ({
		...s,
		applied: { sha: previous, appliedAt: new Date().toISOString() },
		previous: undefined,
		failed: { sha: broken, failedAt: new Date().toISOString(), step: "startup" },
	}));
	recordDeployEvent({ part: "dashboard", kind: "rolled-back", sha: previous, from: broken });
	log(`Dashboard: rolled back from ${versionLabel(broken)} to ${versionLabel(previous)}`);
	return true;
}

/**
 * Runs the dashboard and keeps it running, and updates it when asked.
 * `exclusive` is the dashboard's own lock, so its builds, swaps and
 * rollbacks run one at a time without holding up the bot's.
 */
export class DashboardRunner {
	private child: ChildProcess | null = null;
	private exited: Promise<void> | null = null;
	private stopping = false;
	/** Held down for a swap: the loop waits rather than start it again. */
	private paused = false;
	private probation: { sha: string; strikes: number } | null = null;
	/** A swap or rollback in progress, which stop() lets finish so the build is whole. */
	private busy: Promise<unknown> = Promise.resolve();
	private readonly command: string[];

	constructor(
		private readonly live: string,
		private readonly exclusive: <T>(work: () => Promise<T>) => Promise<T>,
	) {
		this.command = (process.env.AMHRA_DASHBOARD_START ?? "bun run start").split(" ").filter(Boolean);
	}

	start(): void {
		this.killLeftover();
		void this.loop();
	}

	/**
	 * Kills a dashboard group left by a supervisor that died without stop()
	 * (it is detached, so launchd does not). Only if a process in that group
	 * still looks like ours, so a reused pid is left alone.
	 */
	private killLeftover(): void {
		try {
			const pid = Number(readFileSync(dashboardPidFile(), "utf8"));
			// Never our own group (a new supervisor can get the old pid).
			if (!(pid > 0) || pid === process.pid) return;
			const rows = (spawnSync("ps", ["-A", "-o", "pid=,pgid=,args="], { encoding: "utf8" }).stdout ?? "")
				.split("\n")
				.map((line) => line.trim().split(/\s+/));
			const ownPgid = Number(rows.find(([p]) => Number(p) === process.pid)?.[1]);
			if (pid === ownPgid) return;
			const ours = rows.some(([, pgid, ...args]) => {
				const cmd = args.join(" ");
				return Number(pgid) === pid && (cmd === this.command.join(" ") || /(^|\/)next(-server)?(\s|$)/.test(cmd));
			});
			if (ours) {
				log(`Dashboard: killing the group ${pid} left from before`);
				process.kill(-pid, "SIGKILL");
			}
		} catch {}
	}

	private spawnOnce(): Promise<void> {
		const [command, ...args] = this.command;
		this.exited = new Promise((resolve) => {
			const child = spawn(command, args, {
				cwd: this.live,
				stdio: "inherit",
				// Its own process group, so kill() reaches `next start` under `bun run`.
				detached: true,
				env: { ...process.env, ...scrubbedEnv(), NODE_ENV: "production" },
			});
			this.child = child;
			try {
				if (child.pid) writeFileSync(dashboardPidFile(), String(child.pid));
			} catch {}
			child.on("error", (error) => {
				log(`Dashboard: could not start: ${error.message}`);
				this.child = null;
				resolve();
			});
			child.on("exit", (code, signal) => {
				log(`Dashboard: exited (${signal ?? code})`);
				this.child = null;
				resolve();
			});
		});
		return this.exited;
	}

	private async loop() {
		let backoffMs = 5_000;
		while (!this.stopping) {
			if (this.paused) {
				await sleep(500);
				continue;
			}
			const startedAt = Date.now();
			await this.spawnOnce();
			if (this.stopping) break;
			if (this.paused) continue;
			const upFor = Date.now() - startedAt;
			if (this.probation && upFor >= PROBATION_MS) this.probation = null;
			if (this.probation) {
				this.probation.strikes += 1;
				if (this.probation.strikes >= STRIKES) {
					const broken = this.probation.sha;
					this.probation = null;
					log(`Dashboard: ${versionLabel(broken)} keeps falling over; rolling back`);
					if (!(await this.exclusive(() => (this.busy = rollBackDashboard(this.live, broken))))) {
						updateDash((d) => ({ ...d, failed: { sha: broken, failedAt: new Date().toISOString(), step: "rollback" } }));
						recordDeployEvent({ part: "dashboard", kind: "rollback-failed", sha: broken, step: "rollback" });
					}
					continue;
				}
			}
			backoffMs = upFor > PROBATION_MS ? 5_000 : Math.min(backoffMs * 2, 60_000);
			await sleep(backoffMs);
		}
	}

	private async kill(): Promise<void> {
		const exited = this.exited;
		if (!this.child || !exited) return;
		const child = this.child;
		const group = (signal: NodeJS.Signals) => {
			try {
				if (child.pid) process.kill(-child.pid, signal);
			} catch {
				child.kill(signal);
			}
		};
		group("SIGTERM");
		const timer = setTimeout(() => group("SIGKILL"), 10_000);
		await exited;
		clearTimeout(timer);
	}

	/** Stops the dashboard for good, as the supervisor exits. */
	async stop(): Promise<void> {
		this.stopping = true;
		await this.busy.catch(() => undefined);
		await this.kill();
		rmSync(dashboardPidFile(), { force: true });
	}

	/** Checks for a new dashboard release, builds it and swaps it in. */
	async update(): Promise<void> {
		if (process.env.AMHRA_DASHBOARD_UPDATE === "0") return;
		const result = await this.exclusive(() => stageDashboard(this.live));
		const lastCheck: LastCheck = { at: new Date().toISOString(), outcome: result.outcome };
		if ("sha" in result && result.sha) lastCheck.sha = result.sha;
		if (result.outcome === "unreachable") lastCheck.error = result.error.slice(0, 300);
		updateDash((d) => ({ ...d, lastCheck }));
		if (result.outcome !== "built" || this.stopping) return;
		await this.exclusive(
			() =>
				(this.busy = (async () => {
					if (this.stopping) return;
					this.paused = true;
					try {
						await this.kill();
						const sha = await applyDashboard(this.live, result);
						if (sha) this.probation = { sha, strikes: 0 };
					} finally {
						this.paused = false;
					}
				})()),
		);
	}
}

/** The first run: what is checked out is what runs. */
export async function recordDashboardCheckout(live: string): Promise<void> {
	if (dashState().applied) return;
	const sha = await git(live, "rev-parse", "HEAD").catch(() => null);
	if (sha) updateDash((d) => ({ ...d, applied: { sha, appliedAt: new Date().toISOString() } }));
}
