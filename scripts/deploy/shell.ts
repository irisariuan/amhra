import { type ChildProcess, spawn } from "node:child_process";
import {
	cpSync,
	existsSync,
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

/** Runs a command and returns what it printed, trimmed. Its errors go to the log too. */
export function capture(
	command: string,
	args: string[],
	cwd: string,
): Promise<{ code: number; out: string; err: string }> {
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
		child.on("close", (code) => resolve({ code: code ?? 1, out: out.trim(), err: err.trim() }));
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

/**
 * Moves the live checkout forward to `sha`, which it already fetched. Git
 * refuses when a file the release changes was edited here (a `bun install`
 * that rewrote bun.lock is enough), and that kept every later release out
 * until someone cleaned up by hand. So those files, and only those, are put in
 * a git stash first: nothing is lost, and `git stash pop` brings them back.
 * Returns the files put aside. When it throws, the checkout is as it was.
 */
export async function fastForward(live: string, sha: string): Promise<string[]> {
	const list = async (...args: string[]) => (await git(live, ...args)).split("\0").filter(Boolean);
	try {
		// Paths from the top of the checkout, whatever the directory is.
		const changes = new Set(await list("diff", "--name-only", "--no-renames", "-z", "HEAD", sha));
		const edited = [
			...(await list("diff", "--name-only", "--no-renames", "-z", "HEAD")),
			...(await list("ls-files", "--others", "--exclude-standard", "--full-name", "-z", ":/")),
		];
		const aside = [...new Set(edited)].filter((file) => changes.has(file));
		if (aside.length) {
			await git(
				live,
				// A host may have no git name set, and a stash is a commit.
				"-c", "user.name=amhra-deploy", "-c", "user.email=deploy@localhost",
				"stash", "push", "--quiet", "--include-untracked",
				"-m", `amhra: put aside for ${sha.slice(0, 7)}`,
				"--", ...aside.map((file) => `:(top,literal)${file}`),
			);
		}
		try {
			await git(live, "merge", "--quiet", "--ff-only", sha);
		} catch (error) {
			// It may have written the new files already and failed on the branch
			// after: put the old ones back, leaving edits it did not touch.
			await git(live, "read-tree", "-m", "-u", sha, "HEAD");
			if (aside.length) await git(live, "stash", "pop", "--quiet", "--index");
			throw error;
		}
		if (aside.length) log(`Put local edits aside in git stash: ${aside.join(", ")}`);
		return aside;
	} catch (error) {
		throw new StepError("apply", (error as Error).message);
	}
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
