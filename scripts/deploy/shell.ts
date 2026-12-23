import { type ChildProcess, spawn } from "node:child_process";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	renameSync,
	rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Helpers the deploy scripts share. Node APIs only, so Bun and Node both run them. */

/** A step that failed, named so the state file can say which. */
export class StepError extends Error {
	constructor(
		readonly step: string,
		message: string,
	) {
		super(`${step}: ${message}`);
	}
}

export function log(...args: unknown[]) {
	console.log(`[deploy ${new Date().toISOString()}]`, ...args);
}

/** Where the deploy keeps what is not the live checkout. */
export function deployHome(): string {
	return process.env.AMHRA_DEPLOY_HOME ?? join(homedir(), ".amhra");
}

export function stagingDir(): string {
	return process.env.AMHRA_STAGING ?? join(deployHome(), "staging");
}

/** Rust builds the bot can switch to without a restart, one per commit. */
export function nativeHome(): string {
	return join(deployHome(), "native");
}

/** New code the bot can take in while it runs, one folder per commit. */
export function hotHome(): string {
	return join(deployHome(), "hot");
}

/**
 * The build that ran at `sha`, kept when a release went in without a restart.
 * In the checkout, so that it is on the same disk and a rename is all it takes.
 */
export function keptDist(live: string, sha: string): string {
	return join(live, ".dist", sha);
}

export function backupDir(): string {
	return join(deployHome(), "previous");
}

export function repoName(): string {
	return process.env.AMHRA_REPO ?? "irisariuan/amhra";
}

/** The `run` children still going, so an exiting supervisor can end them. */
const running = new Set<ChildProcess>();

/**
 * Ends every `run` child still going (an install or a build). Call it right
 * before process.exit: a supervisor that exits otherwise leaves them behind,
 * and the next one then builds in the same folder while they still write it.
 */
export function killRunning(): void {
	for (const child of running) child.kill("SIGTERM");
	running.clear();
}

/**
 * Runs a command to the end. Output goes to the supervisor's own, which is the
 * log launchd keeps. Throws a StepError unless it exits 0.
 */
export function run(
	step: string,
	command: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv = {},
): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			cwd,
			env: { ...process.env, ...env },
			stdio: ["ignore", "inherit", "inherit"],
		});
		running.add(child);
		child.on("error", (error) => {
			running.delete(child);
			reject(new StepError(step, `${command} could not start: ${error.message}`));
		});
		child.on("exit", (code, signal) => {
			running.delete(child);
			if (code === 0) resolve();
			else
				reject(
					new StepError(
						step,
						`${command} ${args.join(" ")} exited ${signal ?? code}`,
					),
				);
		});
	});
}

/** Runs a command and returns what it printed, trimmed (`raw` is not). Its errors go to the log too. */
export function capture(
	command: string,
	args: string[],
	cwd: string,
): Promise<{ code: number; out: string; raw: string; err: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk) => {
			out += chunk;
		});
		child.stderr.on("data", (chunk) => {
			err += chunk;
			process.stderr.write(chunk);
		});
		child.on("error", reject);
		// "close" rather than "exit": all of its output has arrived by then.
		child.on("close", (code) => resolve({ code: code ?? 1, out: out.trim(), raw: out, err: err.trim() }));
	});
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
	const { code, out, err } = await capture("git", args, cwd);
	if (code !== 0) throw new StepError("git", `git ${args.join(" ")} exited ${code}${err ? `: ${err}` : ""}`);
	return out;
}

/** Whether `git` exits 0, for the commands that answer yes or no that way. */
export async function gitOk(cwd: string, ...args: string[]): Promise<boolean> {
	return (await capture("git", args, cwd)).code === 0;
}

/** The commit the newest stash entry is, or null without one. */
async function newestStash(live: string): Promise<string | null> {
	return (await capture("git", ["rev-parse", "--quiet", "--verify", "refs/stash"], live)).out || null;
}

/** Whether something other than a directory is at `path`, a dead link included. */
function isFile(path: string): boolean {
	try {
		return !lstatSync(path).isDirectory();
	} catch {
		// Not there, or a folder on the way to it is a file here.
		return false;
	}
}

/**
 * Moves the live checkout forward to `sha`, which it already fetched. Git
 * refuses when a file the release changes was edited here (a `bun install`
 * that rewrote bun.lock is enough), and that kept every later release out
 * until someone cleaned up by hand. So those files, and only those, are put in
 * a git stash first: nothing is lost, and `git stash pop` brings them back.
 * Returns the files put aside. When it throws, it has put the checkout back
 * as it was, or the message starts with what it could not put back.
 */
export async function fastForward(live: string, sha: string): Promise<string[]> {
	// One git command, its own words first: the history keeps 300 characters.
	const step = async (name: string, ...args: string[]) => {
		const { code, out, err } = await capture("git", args, live);
		if (code !== 0) throw new StepError("apply", `git ${name} failed: ${err || out || `it exited ${code}`}`);
	};
	// Not trimmed: a name can start with a space. Paths are from the top.
	const names = async (...args: string[]) => {
		const { code, raw, err } = await capture("git", ["diff", "--name-only", "--no-renames", "-z", ...args], live);
		if (code !== 0) throw new StepError("apply", `git diff failed: ${err || `it exited ${code}`}`);
		return raw.split("\0").filter(Boolean);
	};
	const top = await git(live, "rev-parse", "--show-toplevel");
	const spec = (files: string[]) => files.map((file) => `:(top,literal)${file}`);
	const listed = async (files: string[], ...args: string[]) =>
		files.length
			? (await capture("git", ["ls-files", ...args, "--full-name", "-z", "--", ...spec(files)], live)).raw
					.split("\0")
					.filter(Boolean)
			: [];
	const changes = new Set(await names("HEAD", sha));
	const inTheWay = (await names("--diff-filter=A", "HEAD", sha)).filter((file) => isFile(join(top, file)));
	const aside = [
		...new Set([
			...(await names("HEAD")).filter((file) => changes.has(file)),
			// Files here that the release brings its own of. Git would write
			// over an ignored one without a word. Git is asked too, as a path
			// through a symlink is not a file of this checkout.
			...(await listed(inTheWay, "--others")),
		]),
	];
	const before = await newestStash(live);
	let merging = false;
	try {
		if (aside.length) {
			// `git rm`: a stash cannot name a file that is gone from the index too.
			const tracked = new Set(await listed(aside));
			const removed = aside.filter((file) => !tracked.has(file) && !isFile(join(top, file)));
			if (removed.length) await step("reset", "reset", "--quiet", "--", ...spec(removed));
			await step(
				"stash",
				// A host may have no git name set, and a stash is a commit.
				"-c", "user.name=amhra-deploy", "-c", "user.email=deploy@localhost",
				// --all: ignored files as well, though only those named.
				"stash", "push", "--quiet", "--all", "-m", `amhra: put aside for ${sha.slice(0, 7)}`,
				"--", ...spec(aside),
			);
		}
		merging = true;
		// No hooks: one that leaves something running would hold the apply up.
		// An ignored folder where the release has a file makes git refuse
		// rather than delete the folder.
		await step(
			"merge",
			"-c", "core.hooksPath=/dev/null",
			"merge", "--quiet", "--ff-only", "--no-overwrite-ignore", sha,
		);
	} catch (error) {
		// It may have written the new files already and failed on the branch
		// after: put the old ones back, leaving edits it did not touch.
		const undone = !merging || (await gitOk(live, "read-tree", "-m", "-u", sha, "HEAD"));
		// Only a stash made here: an older one is someone else's.
		const stashed = (await newestStash(live)) !== before;
		const restored =
			!stashed ||
			// --index fails when another file is staged; without it that file
			// only loses its "staged" mark.
			(await gitOk(live, "stash", "pop", "--quiet", "--index")) ||
			(await gitOk(live, "stash", "pop", "--quiet"));
		throw new StepError(
			"apply",
			(restored ? "" : "local edits are left in git stash (see `git stash list`). ") +
				(undone ? "" : "Some of the release's files may be left in the checkout. ") +
				(error as Error).message.replace(/^apply: /, ""),
		);
	}
	if (aside.length) log(`Put local edits aside in git stash: ${aside.join(", ")}`);
	return aside;
}

/** What the history says about files `fastForward` put aside. */
export function asideNote(files: string[]): { detail?: string } {
	if (!files.length) return {};
	return { detail: `local edits put aside (git stash pop brings them back): ${files.join(", ")}`.slice(0, 300) };
}

/**
 * Moves a file or directory, replacing what is at the destination. A rename
 * when both are on one disk, which is what makes the swap take seconds.
 */
export function move(from: string, to: string) {
	if (!existsSync(from)) return;
	rmSync(to, { recursive: true, force: true });
	mkdirSync(dirname(to), { recursive: true });
	try {
		renameSync(from, to);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
		cpSync(from, to, { recursive: true, verbatimSymlinks: true });
		rmSync(from, { recursive: true, force: true });
	}
}

export function copy(from: string, to: string) {
	if (!existsSync(from)) return;
	rmSync(to, { recursive: true, force: true });
	mkdirSync(dirname(to), { recursive: true });
	cpSync(from, to, { recursive: true, verbatimSymlinks: true });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
