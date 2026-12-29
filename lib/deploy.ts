import {
	closeSync,
	copyFileSync,
	existsSync,
	fsyncSync,
	linkSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * The bot's half of the deploy loop. docs/DEPLOY.md has the whole picture.
 *
 * CI publishes a GitHub release for every commit on main that passed it, and
 * only those. The supervisor on the host (scripts/deploy/run.ts) checks for a
 * new release, builds it in a staging clone (scripts/deploy/stage.ts), and
 * records the result here. Nothing it does touches the running bot: a music bot
 * that restarts itself mid-song is worse than one that is a few commits behind.
 *
 * Applying is two steps that meet in this file. The bot sets `applyRequested`
 * and exits, either because an admin applied it from the dashboard or because lib/autoUpgrade.ts
 * saw that no server was listening to anything. The supervisor, which restarts
 * the bot on every exit, sees the flag while the process is down, fast-forwards
 * the checkout, moves the staged build in, and starts the new version. The swap
 * happens with nothing running, so no module ever loads against a tree that
 * changed underneath it. If the new version then fails to stay up, the
 * supervisor puts the old one back and marks the release as failed.
 *
 * The state file lives outside the repository (see `statePath`) because both
 * halves need it and neither should be dirtying the checkout to get at it.
 */

/** A commit the deploy agent has built and tested, waiting to be applied. */
export interface PendingRelease {
	sha: string;
	/** First line of the commit message, for showing a human what is waiting. */
	subject: string;
	/** ISO timestamp of when the staging build finished. */
	builtAt: string;
	/** The GitHub release it came from, such as `build-42`. */
	tag?: string;
	/**
	 * Set when the release must not be applied without a person: a changed
	 * database schema needs `prisma db push`, which nothing here runs. The bot
	 * leaves such a release for an admin to apply from the dashboard.
	 */
	manualReason?: string;
	/** How it can go into the running bot, when it can (lib/hotUpgrade.ts). */
	hot?: HotRelease;
	/** Why it cannot, and needs the bot to start again. */
	restartReason?: string;
}

/** A release that only replaces modules, and never stops the bot. */
export interface HotRelease {
	/** The commit running when it was built; it only fits that one. */
	basedOn: string;
	/** A digest of the build it was compared with, which the bot has to have in memory. */
	build: string;
	/** Holds the new code of the modules below. */
	dir: string;
	/** Compiled modules to run again, in order, as paths in dist. */
	replace: string[];
	/** Compiled modules the running version does not have. */
	add: string[];
}

export interface OneOffWindow {
	/** ISO time it starts. */
	start: string;
	minutes: number;
	/** Shown in the announcement. */
	reason?: string;
}

/** Rust binaries from a release, kept apart from the checkout. */
export interface NativeBuild {
	sha: string;
	/** Holds amhra-sidecar and amhra-fetch. */
	dir: string;
	/** The commit running when it was staged; it only fits that one. */
	basedOn: string;
}

export interface DeployState {
	/** The commit currently running, as of the last apply. */
	applied?: { sha: string; appliedAt: string };
	/**
	 * Where the live checkout's source is when someone moved it by hand (a
	 * `git pull`) past `applied`. Only the source moved: the built code (dist,
	 * node_modules, the Rust binaries) is still from `applied`. Cleared by the
	 * next apply or rollback.
	 */
	liveHead?: {
		sha: string;
		seenAt: string;
		/** Releases dropped because the checkout already had them. */
		skipped?: string[];
	};
	/** Built, tested, and ready — the thing the dashboard's Apply applies. */
	pending?: PendingRelease;
	/**
	 * A commit whose staging build failed. Kept so the agent stops retrying a
	 * commit it already knows is broken, and so the failure is visible.
	 */
	failed?: { sha: string; failedAt: string; step: string };
	/**
	 * Set by the bot immediately before exiting, cleared by the supervisor.
	 * True applies `pending`; false asks for a plain restart.
	 */
	applyRequested?: boolean;
	/**
	 * Set by the bot to have the pending release's files put in place while it
	 * runs (`PendingRelease.hot`). The supervisor clears it once `applied` says
	 * they are, or once it has given up. The bot then runs the new code.
	 */
	hotRequested?: { sha: string; at: string };
	/**
	 * A release whose Rust binaries can run under the code running now: only
	 * Rust changed between the two, and not the protocol between them. Staged
	 * by the supervisor into its own directory; the bot moves servers onto it
	 * one at a time (lib/nativeUpgrade.ts), without waiting for every server
	 * to be quiet.
	 */
	nativeStaged?: NativeBuild;
	/**
	 * Set by the bot as it goes offline for a maintenance window: the
	 * supervisor updates and keeps it off until then (ISO time).
	 */
	maintenanceUntil?: string;
	/**
	 * Set when an admin ends a maintenance window early from the host
	 * (tools/maintenance.ts): the end the window had (ISO time). Until then
	 * the bot does not go offline again for the same window.
	 */
	maintenanceEndedEarly?: string;
	/** A one-off maintenance window an admin scheduled from the dashboard. */
	maintenance?: OneOffWindow;
	/**
	 * A release being built in staging right now (`pending` is cleared while
	 * it builds). A window starting then still has an update to wait for.
	 */
	staging?: { sha: string; startedAt: string; tag?: string };
	/** The Rust binaries the bot switched to, until the next full apply. */
	native?: NativeBuild;
	/** What `native` was before the last switch: where a crashing build goes back to. */
	previousNative?: NativeBuild;
	/**
	 * A release just applied by a supervisor that then exited to let its
	 * newer self run; the new one keeps watching it for crashes.
	 */
	probation?: string;
	/** What ran before the last apply, kept until the new one has stayed up. */
	previous?: {
		sha: string;
		/**
		 * Set when the last apply was done without a restart: only `dist` was
		 * kept, beside the new one, as the rest did not change.
		 */
		hot?: boolean;
	};
	/**
	 * Set by the bot when an admin asks for a release check from the
	 * dashboard (ISO time). The supervisor clears it and checks at once
	 * instead of waiting for its next round.
	 */
	checkRequested?: string;
	/** When the supervisor last asked GitHub for a release, and what came of it. */
	lastCheck?: LastCheck;
	/**
	 * The dashboard, when the supervisor runs it too (AMHRA_DASHBOARD_DIR;
	 * scripts/deploy/dashboard.ts). Absent when it does not.
	 */
	dashboard?: DashboardDeployState;
}

/** The dashboard's deploy: simpler than the bot's, as nothing waits for quiet. */
export interface DashboardDeployState {
	/** The commit the dashboard runs. */
	applied?: { sha: string; appliedAt: string };
	/** What ran before the last apply; its build is kept to roll back to. */
	previous?: { sha: string };
	/** A release that failed to build here, or kept crashing once applied. */
	failed?: { sha: string; failedAt: string; step: string };
	/** A release being built right now. */
	staging?: { sha: string; startedAt: string; tag?: string };
	/** Failed builds of a release so far, so a passing outage is tried again. */
	attempts?: { sha: string; n: number };
	lastCheck?: LastCheck;
}

export interface LastCheck {
	/** ISO time it finished. */
	at: string;
	/**
	 * none: no release yet; running: the newest is what runs; staged: it is
	 * already waiting; failed: it failed here before; built: it was just
	 * staged; unreachable: GitHub could not be read.
	 */
	outcome: "none" | "running" | "staged" | "failed" | "built" | "unreachable";
	sha?: string;
	error?: string;
}

/**
 * The failure still worth showing: one that nothing was applied after. The
 * record itself stays in the state, so that the release is not tried again,
 * but once a later release is in, it says nothing about the version running.
 * A rollback writes `applied` and `failed` together, `applied` first, so its
 * failure still shows. Works for the bot's state and for the dashboard's.
 */
export function standingFailure(
	state: Pick<DeployState, "applied" | "failed"> | null | undefined,
): { sha: string; failedAt: string; step: string } | null {
	const failed = state?.failed;
	if (!failed) return null;
	const appliedAt = Date.parse(state?.applied?.appliedAt ?? "");
	return appliedAt > Date.parse(failed.failedAt) ? null : failed;
}

export function statePath(): string {
	return (
		process.env.AMHRA_DEPLOY_STATE ?? join(homedir(), ".amhra", "state.json")
	);
}

/** The last state written, to go back to when the state file is damaged. */
function backupPath(): string {
	return `${statePath()}.bak`;
}

/** The state in the file, or null when it holds something else (cut short, empty). */
function parseState(path: string): DeployState | null {
	const text = readFileSync(path, "utf8");
	try {
		const state: unknown = JSON.parse(text);
		if (typeof state !== "object" || state === null || Array.isArray(state)) return null;
		return state as DeployState;
	} catch {
		return null;
	}
}

function readBackup(): DeployState | null {
	try {
		return parseState(backupPath());
	} catch {
		return null;
	}
}

/**
 * Reads the deploy state, or null when there is none. A host without the deploy
 * agent installed is the normal case for a development checkout, not an error.
 * A damaged state file reads as its backup.
 */
export function readDeployState(): DeployState | null {
	const path = statePath();
	if (!existsSync(path)) return null;
	try {
		return parseState(path) ?? readBackup();
	} catch {
		return readBackup();
	}
}

/**
 * The state an update starts from. Unlike readDeployState, a file that cannot
 * be read at all throws: it may be fine, and must not be written over. A
 * damaged one is kept as `<state>.damaged` for a person to look at.
 */
function readStateToChange(): DeployState {
	const path = statePath();
	if (!existsSync(path)) return {};
	const state = parseState(path);
	if (state) return state;
	const backup = readBackup();
	try {
		copyFileSync(path, `${path}.damaged`);
	} catch {}
	console.error(
		`The deploy state file is damaged (${path}); ${backup ? "going on from its backup" : "it has no usable backup, starting over"}`,
	);
	return backup ?? {};
}

/** Writes a file in one step, and to the disk before it takes the old one's place. */
function replaceFile(path: string, text: string): void {
	const tmp = `${path}.${process.pid}.tmp`;
	const fd = openSync(tmp, "w");
	try {
		writeFileSync(fd, text);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, path);
}

/**
 * Replaces the state file in one step. The bot and the supervisor both write
 * it, so a reader must never see half a file.
 */
export function writeDeployState(state: DeployState): void {
	const path = statePath();
	mkdirSync(dirname(path), { recursive: true });
	const text = `${JSON.stringify(state, null, 2)}\n`;
	replaceFile(path, text);
	try {
		replaceFile(backupPath(), text);
	} catch (error) {
		// The state itself is saved; only the spare copy is behind.
		console.error("Could not back up the deploy state:", error);
	}
}

/**
 * A lock whose holder is alive is waited for; one whose holder is dead is
 * taken over at once. This is only a backstop for a pid the OS has given to
 * some other process since, so it is far longer than any real hold (a few ms).
 */
const ABANDONED_LOCK_MS = 60_000;
/** An empty lock (pid not yet written) older than this was abandoned. */
const EMPTY_LOCK_MS = 1_000;
/** How long to wait for a live holder before giving up with an error. */
const LOCK_WAIT_MS = 5_000;

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: it exists but belongs to someone else.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function readLock(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

/**
 * Whether the lock holding `token` was left by a process that is gone. An
 * empty token is a holder between creating the file and writing its pid.
 * The age check uses the distance either way, so a clock that moved back
 * cannot keep an abandoned lock alive.
 */
function abandoned(path: string, token: string): boolean {
	const pid = Number(token.split(":")[0]);
	if (token && Number.isInteger(pid) && pid > 0 && !processAlive(pid)) return true;
	try {
		// The pid is written right after the file is made, so an empty lock
		// that is not brand new was left by an owner that died in between.
		const limit = token ? ABANDONED_LOCK_MS : EMPTY_LOCK_MS;
		return Math.abs(Date.now() - statSync(path).mtimeMs) > limit;
	} catch {
		return false;
	}
}

/**
 * Takes an abandoned lock out of the way. It is renamed first, which only one
 * process can do; if what was renamed is not the lock that was judged
 * abandoned (another process took over and locked in between), it is put
 * back with link, which fails rather than replace a lock someone holds now.
 */
function clearAbandoned(path: string, token: string): void {
	const aside = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`;
	try {
		renameSync(path, aside);
	} catch {
		return; // Someone else moved it first.
	}
	try {
		if (readLock(aside) !== token) linkSync(aside, path);
	} catch {
		// A new lock is already in place: leave it.
	} finally {
		try {
			unlinkSync(aside);
		} catch {}
	}
}

/**
 * Runs `work` while holding `<state>.lock`. The bot and the supervisor are
 * separate processes that both read, change and write the state, so without
 * this one side's change (an applyRequested, a checkRequested) can be lost.
 * Synchronous on purpose: callers expect updateDeployState to return the state.
 * The lock file holds its owner's pid, so a crashed owner's lock is taken
 * over at once and an owner only ever removes its own lock.
 */
function withStateLock<T>(work: () => T): T {
	const path = `${statePath()}.lock`;
	mkdirSync(dirname(path), { recursive: true });
	const mine = `${process.pid}:${Math.random().toString(36).slice(2)}`;
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		let fd: number;
		try {
			fd = openSync(path, "wx");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const token = readLock(path);
			if (token === null) continue; // Released just now: try again.
			if (abandoned(path, token)) {
				clearAbandoned(path, token);
				continue;
			}
			if (Date.now() > deadline) {
				throw new Error(`The deploy state stayed locked for ${LOCK_WAIT_MS} ms (${path})`);
			}
			sleepSync(10);
			continue;
		}
		try {
			writeSync(fd, mine);
		} catch (error) {
			// An empty lock would hold everyone off: take it back out.
			closeSync(fd);
			try {
				unlinkSync(path);
			} catch {}
			throw error;
		}
		closeSync(fd);
		break;
	}
	try {
		return work();
	} finally {
		// Only our own: if it was taken over, the file is someone else's now.
		// A missing file may be a takeover that is about to put ours back
		// (clearAbandoned's link), so look again a few times before leaving.
		for (let tries = 0; tries < 4; tries++) {
			const token = readLock(path);
			if (token === mine) {
				try {
					unlinkSync(path);
					break;
				} catch {
					// Moved aside by a takeover between the read and the
					// unlink: it may be put back, so look again.
					if (tries < 3) sleepSync(5);
					continue;
				}
			}
			if (token !== null) break;
			if (tries < 3) sleepSync(5);
		}
	}
}

/**
 * Reads, changes and writes the state under a lock shared by the bot and the
 * supervisor, so neither overwrites a change the other just made.
 */
export function updateDeployState(
	change: (state: DeployState) => DeployState,
): DeployState {
	return withStateLock(() => {
		const next = change(readStateToChange());
		writeDeployState(next);
		return next;
	});
}

/** What is waiting to be applied, if anything. */
export function pendingRelease(): PendingRelease | null {
	return readDeployState()?.pending ?? null;
}

/**
 * Flags the staged release to be applied on the next start. Returns what will
 * be applied, or null when there is nothing staged — the caller should say so
 * rather than restart into the same commit for no reason.
 */
export function requestApply(): PendingRelease | null {
	let pending: PendingRelease | null = null;
	updateDeployState((state) => {
		pending = state.pending ?? null;
		return pending ? { ...state, applyRequested: true } : state;
	});
	return pending;
}

/**
 * Flags a plain restart with no version change — for getting out of a wedged
 * state. Recorded the same way so the supervisor logs it alongside applies.
 */
export function requestRestart(): void {
	updateDeployState((state) => ({ ...state, applyRequested: false }));
}

/**
 * Asks the supervisor to look for a new release now. Only staging follows,
 * which never touches the running bot, so this is safe at any time.
 */
export function requestCheck(): void {
	updateDeployState((state) => ({ ...state, checkRequested: new Date().toISOString() }));
}

/**
 * When the live checkout was pulled by hand past the last apply: what to tell
 * a person, as the built code still comes from that apply.
 */
export function handPulled(state = readDeployState()) {
	const head = state?.liveHead?.sha;
	const built = state?.applied?.sha;
	if (!head || head === built) return null;
	return {
		sha: head,
		builtFrom: built ?? null,
		note: `source pulled by hand to ${head.slice(0, 7)}; built code is from ${built ? built.slice(0, 7) : "an unknown commit"}`,
	};
}

/**
 * The Rust binaries switched to without a restart, when they still fit the
 * code running now. Any full apply moves on from them.
 */
export function activeNative(state = readDeployState()): NativeBuild | null {
	const native = state?.native;
	if (!native || native.basedOn !== state?.applied?.sha) return null;
	return native;
}

/** A staged Rust build that fits the code running now and is not in use yet. */
export function stagedNative(state = readDeployState()): NativeBuild | null {
	const staged = state?.nativeStaged;
	if (!staged || staged.basedOn !== state?.applied?.sha) return null;
	if (staged.sha === state?.native?.sha) return null;
	return staged;
}
