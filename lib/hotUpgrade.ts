import { basename, join } from "node:path";
import { type DeployState, type HotRelease, type PendingRelease, readDeployState, updateDeployState } from "./deploy";
import { swapModules } from "./hotSwap";
import { reloadLanguages } from "./language";
import { logger } from "./log/logger";
import { event } from "./server/event";
import { versionLabel } from "./version";

const log = logger("update");

/**
 * Taking in a release without a restart, when it only changed code that can be
 * replaced while the bot runs. Music plays on, and nobody has to be waited for.
 *
 * The supervisor decides which releases those are as it builds them
 * (scripts/deploy/hot.ts). Then, here:
 *
 * 1. try the new code: run it in place, make the API from it, and put
 *    everything back (hotSwap.ts). If that fails, the release waits for a
 *    restart like any other;
 * 2. have the supervisor put its files in place, so that a restart for any
 *    other reason starts the new version;
 * 3. replace the modules for good.
 *
 * If the bot then falls over twice within two minutes, the supervisor puts the
 * version before back, as after a restart.
 */

/** A version that just started may still be rolled back: nothing goes on top of it yet. */
const SETTLED_MS = 150_000;
/** When the last release went in this way: that one may be rolled back as well. */
let lastIn = 0;
const settled = () => process.uptime() * 1000 >= SETTLED_MS && Date.now() - lastIn >= SETTLED_MS;
const LOOK_EVERY_MS = 250;
/** The supervisor may be building the next release first. */
const GIVE_UP_MS = 10 * 60_000;

/** The compiled code this process runs, or null when it runs the TypeScript itself. */
const DIST = basename(__filename) === "hotUpgrade.js" ? join(__dirname, "..") : null;

/** The commit whose code is in memory: what the state file said at start, then each one taken in. */
let inMemory: string | null | undefined;
/** Going in right now: another ask joins it. */
let under: Promise<boolean> | null = null;
/**
 * Makes the API from the code in memory, and returns what puts it to use. Its
 * routes hold on to the functions they were made with, so it is made again.
 * Given by server/host.ts: importing the API here would load it for every test.
 */
let makeApi: () => () => void = () => () => {};

export function makeApiWith(make: () => () => void) {
	makeApi = make;
}

/** Releases that could not go in this way. */
const refused = new Set<string>();

/** The pending release, when it can go into the bot as it runs now. */
export function hotRelease(
	state: DeployState | null,
	running: string | null | undefined,
): (PendingRelease & { hot: HotRelease }) | null {
	const pending = state?.pending;
	if (!pending?.hot || pending.manualReason) return null;
	if (!running || pending.hot.basedOn !== running || state?.applied?.sha !== running) return null;
	return pending as PendingRelease & { hot: HotRelease };
}

/** Called once at start, before anything can be applied. */
export function noteRunning() {
	inMemory = readDeployState()?.applied?.sha ?? null;
}

/**
 * The files are the new version's but the code in memory is not, as taking it
 * in failed at the last step. Only a restart puts that right.
 */
export function behindItsFiles(): boolean {
	const applied = readDeployState()?.applied?.sha;
	return Boolean(!under && inMemory && applied && applied !== inMemory);
}

/** Whether the pending release would go in without a restart if it were applied right now. */
export function hotUpgradeReady(): boolean {
	return hotUpgradeDue() && (under !== null || settled());
}

/** Whether a release is going in, or will, without a restart: then none should be done for it. */
export function hotUpgradeDue(): boolean {
	if (under) return true;
	const release = DIST ? hotRelease(readDeployState(), inMemory) : null;
	return Boolean(release && !refused.has(release.sha));
}

function swap(hot: HotRelease, tryOnly: boolean): string[] {
	let use = () => {};
	const replaced = swapModules({
		live: DIST!,
		from: tryOnly ? hot.dir : DIST!,
		replace: hot.replace,
		add: hot.add,
		tryOnly,
		then: () => {
			use = makeApi();
		},
	});
	if (!tryOnly) use();
	return replaced;
}

/** Leaves the release for a restart, and says why. */
function refuse(release: PendingRelease, error: unknown) {
	refused.add(release.sha);
	const why = String((error as Error)?.message ?? error).slice(0, 200);
	log.warn(`${versionLabel(release.sha, release.tag)} could not go in without a restart, so it waits for one`, { error });
	updateDeployState((s) =>
		s.pending?.sha === release.sha
			? { ...s, pending: { ...s.pending, hot: undefined, restartReason: `its new code did not run in place: ${why}` } }
			: s,
	);
}

/** Has the supervisor put the files in place. False when it did not. */
async function filesInPlace(sha: string): Promise<boolean> {
	updateDeployState((s) => (s.pending?.sha === sha ? { ...s, hotRequested: { sha, at: new Date().toISOString() } } : s));
	const giveUp = Date.now() + GIVE_UP_MS;
	for (;;) {
		const state = readDeployState();
		if (state?.applied?.sha === sha) return true;
		if (state?.hotRequested?.sha !== sha) return false;
		if (Date.now() > giveUp) {
			updateDeployState((s) => (s.hotRequested?.sha === sha ? { ...s, hotRequested: undefined } : s));
			refused.add(sha);
			// It may have been done just before the ask was taken back.
			return readDeployState()?.applied?.sha === sha;
		}
		await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
	}
}

async function takeIn(): Promise<boolean> {
	const release = hotRelease(readDeployState(), inMemory);
	if (!DIST || !release || refused.has(release.sha) || !settled()) return false;
	const { sha, hot } = release;
	const label = versionLabel(sha, release.tag);
	try {
		swap(hot, true);
	} catch (error) {
		// A newer release being built clears this one's files away.
		if (readDeployState()?.pending?.sha === sha) refuse(release, error);
		return false;
	}
	if (!(await filesInPlace(sha))) return false;
	try {
		const replaced = swap(hot, false);
		reloadLanguages();
		event.emitReloadCommands();
		// Last: until all of it is in, the bot is behind its files.
		inMemory = sha;
		lastIn = Date.now();
		log.info(`Now ${label} (${release.subject}), without a restart`, {
			detail: `Replaced: ${replaced.join(", ") || "nothing the bot had loaded"}`,
		});
		return true;
	} catch (error) {
		log.error(`${label} is in place but could not be run. Only a restart puts that right: by itself once no server is listening, or with Apply update on the dashboard`, { error });
		return false;
	}
}

/** Takes the pending release in now, if it can go in without a restart. Never throws. */
export function tryHotUpgrade(): Promise<boolean> {
	under ??= takeIn()
		.catch((error) => {
			log.error("Upgrading without a restart failed", { error });
			return false;
		})
		.finally(() => {
			under = null;
		});
	return under;
}
