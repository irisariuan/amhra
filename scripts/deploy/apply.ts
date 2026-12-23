import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { type PendingRelease, readDeployState, updateDeployState } from "../../lib/deploy";
import { recordDeployEvent } from "../../lib/deployHistory";
import { versionLabel } from "../../lib/version";
import { changedByHand, noteRunningBuild, turnedOff } from "./hot";
import {
	StepError,
	asideNote,
	backupDir,
	copy,
	fastForward,
	git,
	gitOk,
	keptDist,
	log,
	move,
	run,
	stagingDir,
} from "./shell";

/**
 * Swapping a staged release into the live checkout, and back out again.
 *
 * Only the supervisor calls these, and only while the bot is stopped. The live
 * checkout keeps everything git ignores (data/, .env, cache, models), so only
 * what a build makes is swapped: the compiled JavaScript, node_modules (with the
 * generated Prisma client in it) and the Rust binaries. The source moves by a
 * fast-forward of the branch that is checked out.
 */

/** Built output, relative to a checkout. */
const BUILT = ["dist", "node_modules"];
const NATIVE_DIR = join("rust", "target", "release");

/** The Rust binaries and the shared libraries they may link, in the cargo output. */
export function nativeFiles(dir: string): string[] {
	const out = join(dir, NATIVE_DIR);
	if (!existsSync(out)) return [];
	return readdirSync(out).filter(
		(name) =>
			name === "amhra-sidecar" ||
			name === "amhra-fetch" ||
			name === "amhra-fleet" ||
			/\.(dylib|so)(\.|$)/.test(name),
	);
}

function swapOut(live: string, backup: string) {
	rmSync(backup, { recursive: true, force: true });
	mkdirSync(backup, { recursive: true });
	for (const name of BUILT) move(join(live, name), join(backup, name));
	for (const name of nativeFiles(live)) {
		copy(join(live, NATIVE_DIR, name), join(backup, NATIVE_DIR, name));
	}
}

function swapIn(from: string, live: string, keepSource: boolean) {
	for (const name of BUILT) {
		if (keepSource) copy(join(from, name), join(live, name));
		else move(join(from, name), join(live, name));
	}
	// Copied rather than moved: in a local Rust build the staging target
	// directory is a cache, and a missing binary there costs a full relink.
	for (const name of nativeFiles(from)) {
		copy(join(from, NATIVE_DIR, name), join(live, NATIVE_DIR, name));
	}
}

/**
 * Applies the pending release to `live`. Returns the commit now checked out,
 * or null when nothing was applied. Never throws: a failure leaves the old
 * version in place and is recorded.
 */
export async function applyPending(live: string): Promise<string | null> {
	const state = readDeployState();
	const pending = state?.pending;
	if (!pending) {
		updateDeployState((s) => ({ ...s, applyRequested: undefined }));
		return null;
	}
	const staging = stagingDir();
	const before = await git(live, "rev-parse", "HEAD");
	// What ran until now is the last apply's build, even when the source was
	// pulled by hand since: a rollback puts that build back, with its source.
	const ranBefore = state?.applied?.sha ?? before;
	let swapped = false;
	let aside: string[] = [];
	try {
		const staged = await git(staging, "rev-parse", "HEAD");
		if (staged !== pending.sha) {
			throw new StepError("apply", `staging holds ${staged}, not ${pending.sha}`);
		}
		// From the staging clone, which already has the commit: no network.
		await run("apply", "git", ["fetch", "--quiet", staging, pending.sha], live);
		if (!(await gitOk(live, "merge-base", "--is-ancestor", "HEAD", pending.sha))) {
			// Someone moved the live checkout by hand (a `git pull`) past this
			// release: it is already running, or something newer is. Not a failure.
			if (await gitOk(live, "merge-base", "--is-ancestor", pending.sha, "HEAD")) {
				return skipOlder(pending, before);
			}
			throw new StepError(
				"apply",
				`the live checkout has commits the release does not (it is at ${versionLabel(before)}; ` +
					"run `git status` and `git log` there: a local commit or another branch is checked out)",
			);
		}
		swapOut(live, backupDir());
		swapped = true;
		swapIn(staging, live, false);
		aside = await fastForward(live, pending.sha);
	} catch (error) {
		const step = error instanceof StepError ? error.step : "apply";
		log(`Applying ${versionLabel(pending.sha, pending.tag)} failed: ${(error as Error).message}`);
		if (swapped) swapIn(backupDir(), live, true);
		updateDeployState((s) => ({
			...s,
			pending: undefined,
			applyRequested: undefined,
			failed: { sha: pending.sha, failedAt: new Date().toISOString(), step },
		}));
		recordDeployEvent({
			kind: "apply-failed",
			sha: pending.sha,
			tag: pending.tag,
			subject: pending.subject,
			step,
			detail: String((error as Error)?.message ?? error).slice(0, 300),
		});
		return null;
	}
	updateDeployState((s) => ({
		...s,
		applied: { sha: pending.sha, appliedAt: new Date().toISOString() },
		previous: { sha: ranBefore },
		pending: undefined,
		applyRequested: undefined,
		// The full apply brings its own Rust binaries.
		nativeStaged: undefined,
		liveHead: undefined,
	}));
	// The full backup is the one to go back to now.
	dropKept(live);
	log(`Applied ${versionLabel(pending.sha, pending.tag)} (${pending.subject}), was ${versionLabel(ranBefore)}`);
	recordDeployEvent({
		kind: "applied",
		sha: pending.sha,
		from: ranBefore,
		tag: pending.tag,
		subject: pending.subject,
		...asideNote(aside),
	});
	return pending.sha;
}

/** Puts `incoming` where `dist` is, and `dist` at `keep`, by two renames. When it throws, `dist` is as it was. */
function exchangeDist(live: string, incoming: string, keep: string) {
	const dist = join(live, "dist");
	rmSync(keep, { recursive: true, force: true });
	mkdirSync(dirname(keep), { recursive: true });
	renameSync(dist, keep);
	try {
		renameSync(incoming, dist);
	} catch (error) {
		renameSync(keep, dist);
		throw error;
	}
}

/**
 * Finishes a swap of `dist` that was cut short, by an error or a power cut.
 * The state is written last, so a build kept from the version it still names
 * means the new one never counted: the kept one goes back. Without any `dist`,
 * the one a rollback was putting back does.
 */
export function recoverDist(live: string) {
	const state = readDeployState();
	const dist = join(live, "dist");
	const kept = (sha: string | undefined) => (sha && existsSync(keptDist(live, sha)) ? keptDist(live, sha) : null);
	const back = kept(state?.applied?.sha) ?? (existsSync(dist) ? null : kept(state?.previous?.sha));
	if (!back) return;
	rmSync(dist, { recursive: true, force: true });
	renameSync(back, dist);
	log("Put the compiled code of the running version back: a swap of it had not finished");
}

/**
 * Puts the pending release's files in place while the bot runs, for one that
 * only replaces modules (hot.ts decides which those are). `dist` is swapped by
 * two renames; node_modules and the Rust binaries are the same in both
 * versions and are left alone. The bot, which asked for this, then runs the
 * new code (lib/hotUpgrade.ts). Returns the commit, or null when nothing was
 * done. A failure puts the files back and leaves the release for a restart.
 */
export async function applyHot(live: string): Promise<string | null> {
	const state = readDeployState();
	const pending = state?.pending;
	const asked = state?.hotRequested?.sha;
	if (!asked) return null;
	const done = () => updateDeployState((s) => ({ ...s, hotRequested: undefined }));
	const ranBefore = state?.applied?.sha;
	// A newer release may have been built, or something else applied, meanwhile.
	if (!ranBefore || !pending?.hot || pending.sha !== asked || pending.hot.basedOn !== ranBefore) {
		done();
		return null;
	}
	const staging = stagingDir();
	const next = join(live, ".dist", "next");
	let aside: string[] = [];
	let why = "its files could not be put in place while the bot ran";
	try {
		// Asked again: it may have been turned off, or built by hand, since it was staged.
		const not = turnedOff() ?? changedByHand(live, pending.hot.build);
		if (not) {
			why = not;
			throw new StepError("apply", not);
		}
		recoverDist(live);
		const staged = await git(staging, "rev-parse", "HEAD");
		if (staged !== pending.sha) throw new StepError("apply", `staging holds ${staged}, not ${pending.sha}`);
		await run("apply", "git", ["fetch", "--quiet", staging, pending.sha], live);
		if (!(await gitOk(live, "merge-base", "--is-ancestor", "HEAD", pending.sha))) {
			throw new StepError("apply", "the live checkout has commits the release does not");
		}
		// Copied, not moved: if the bot cannot use it, the full apply still needs it.
		copy(join(staging, "dist"), next);
		aside = await fastForward(live, pending.sha);
		exchangeDist(live, next, keptDist(live, ranBefore));
		updateDeployState((s) => ({
			...s,
			applied: { sha: pending.sha, appliedAt: new Date().toISOString() },
			previous: { sha: ranBefore, hot: true },
			pending: undefined,
			hotRequested: undefined,
			liveHead: undefined,
			// Rust did not change, so binaries that fitted the old code fit this too.
			...(s.native?.basedOn === ranBefore ? { native: { ...s.native, basedOn: pending.sha } } : {}),
			nativeStaged: undefined,
		}));
	} catch (error) {
		log(`Putting ${versionLabel(pending.sha, pending.tag)} in without a restart failed: ${(error as Error).message}`);
		recoverDist(live);
		rmSync(next, { recursive: true, force: true });
		updateDeployState((s) => ({
			...s,
			hotRequested: undefined,
			...(s.pending?.sha === pending.sha
				? { pending: { ...s.pending, hot: undefined, restartReason: why } }
				: {}),
		}));
		return null;
	}
	noteRunningBuild(live);
	dropKept(live, ranBefore);
	log(`Applied ${versionLabel(pending.sha, pending.tag)} (${pending.subject}) without a restart, was ${versionLabel(ranBefore)}`);
	const count = pending.hot.replace.length + pending.hot.add.length;
	const put = asideNote(aside).detail;
	recordDeployEvent({
		kind: "applied",
		sha: pending.sha,
		from: ranBefore,
		tag: pending.tag,
		subject: pending.subject,
		detail: `without a restart, ${count} ${count === 1 ? "module" : "modules"} replaced${put ? `; ${put}` : ""}`.slice(0, 300),
	});
	return pending.sha;
}

/** Deletes the builds kept in the checkout, but for the one to go back to. */
function dropKept(live: string, but?: string) {
	const home = join(live, ".dist");
	try {
		for (const name of existsSync(home) ? readdirSync(home) : []) {
			if (name !== but) rmSync(join(home, name), { recursive: true, force: true });
		}
	} catch (error) {
		log(`Could not delete an old build in ${home}: ${(error as Error).message}`);
	}
}

/**
 * Drops a pending release the live checkout already has, because it was moved
 * past it by hand. The old release is not tried again.
 */
function skipOlder(pending: PendingRelease, head: string): null {
	log(`${versionLabel(pending.sha, pending.tag)} is already in the live checkout (at ${versionLabel(head)}); nothing to apply`);
	updateDeployState((s) => ({ ...s, pending: undefined, applyRequested: undefined }));
	movedByHand(head, pending);
	return null;
}

/**
 * Records that someone moved the live checkout to `head` by hand (a `git
 * pull`). Only the source moved: dist, node_modules and the Rust binaries are
 * still from the last apply, so `applied`, `previous` and the Rust builds stay
 * as they are and `liveHead` says where the source is. A `release` the
 * checkout already has is noted once, in the log and the history, as it will
 * not be applied. A checkout back at `applied` clears `liveHead`.
 */
export function movedByHand(
	head: string,
	release?: Pick<PendingRelease, "sha" | "tag" | "subject">,
): void {
	let moved = false;
	let skip = false;
	let built: string | undefined;
	updateDeployState((s) => {
		built = s.applied?.sha;
		if (built === head) return s.liveHead ? { ...s, liveHead: undefined } : s;
		const same = s.liveHead?.sha === head;
		const skipped = (same && s.liveHead?.skipped) || [];
		moved = !same;
		skip = Boolean(release) && !skipped.includes(release!.sha);
		return {
			...s,
			liveHead: {
				sha: head,
				seenAt: (same && s.liveHead?.seenAt) || new Date().toISOString(),
				skipped: skip ? [...skipped, release!.sha].slice(-10) : skipped,
			},
		};
	});
	const builtNote = `built code is still from ${built ? versionLabel(built) : "an unknown commit"}`;
	if (moved) log(`The live checkout was moved by hand to ${versionLabel(head)}; ${builtNote}`);
	if (skip && release) {
		const detail = `the live checkout was pulled past it by hand (to ${versionLabel(head)}); ${builtNote}`;
		log(`Skipped ${versionLabel(release.sha, release.tag)}: ${detail}`);
		recordDeployEvent({
			kind: "skipped",
			sha: release.sha,
			tag: release.tag,
			subject: release.subject,
			detail,
		});
	}
}

/**
 * Puts back what ran before the last apply, after the new version failed to
 * stay up, and marks the release failed so it is not staged again.
 */
export async function rollBack(live: string): Promise<boolean> {
	const state = readDeployState();
	const previous = state?.previous?.sha;
	const broken = state?.applied?.sha;
	const kept = previous && state?.previous?.hot ? keptDist(live, previous) : backupDir();
	if (!previous || !broken || !existsSync(kept)) {
		log("Nothing to roll back to");
		return false;
	}
	try {
		// --keep refuses rather than lose a change someone made by hand.
		await run("rollback", "git", ["reset", "--quiet", "--keep", previous], live);
		if (state?.previous?.hot) exchangeDist(live, kept, join(live, ".dist", "broken"));
		else swapIn(kept, live, true);
	} catch (error) {
		log(`Rolling back failed: ${(error as Error).message}`);
		return false;
	}
	updateDeployState((s) => ({
		...s,
		applied: { sha: previous, appliedAt: new Date().toISOString() },
		previous: undefined,
		// Moved on with a release that went in without a restart: back with it.
		...(state?.previous?.hot && s.native?.basedOn === broken ? { native: { ...s.native, basedOn: previous } } : {}),
		liveHead: undefined,
		failed: { sha: broken, failedAt: new Date().toISOString(), step: "startup" },
	}));
	log(`Rolled back from ${versionLabel(broken)} to ${versionLabel(previous)}`);
	recordDeployEvent({ kind: "rolled-back", sha: previous, from: broken });
	return true;
}
