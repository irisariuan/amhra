import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type HotRelease, activeNative } from "../../lib/deploy";
import type { HotPlan } from "./hotPlan";
import { capture, copy, gitOk, hotHome, log } from "./shell";

/**
 * Working out, once a release is built, whether it can go into the running bot
 * by replacing modules (docs/DEPLOY.md, "Without a restart").
 *
 * Two questions: did anything change besides the bot's own code (`outside`,
 * from the commits), and can the code that changed be replaced (hotPlan.ts,
 * from the compiled files)? Any doubt is a restart, as before.
 */

/** What the supervisor itself runs. A release that changes it starts it again, and the bot with it. */
export const SUPERVISOR_FILES = [
	"scripts/deploy/",
	"lib/deploy.ts",
	"lib/deployHistory.ts",
	"lib/version.ts",
	"lib/checkoutSha.ts",
];

/** Files the running bot has nothing to do with, or that the compiled code speaks for. */
const NO_MATTER = [
	/^(docs|test|bench|tools|\.github|\.claude|\.vscode)\//,
	/^scripts\/(?!deploy\/)/,
	/^(lib|commands)\/.+\.ts$/,
	/^(index\.ts|tsconfig\.json|LICENSE|\.gitignore|\.env\.example)$/,
	/^[^/]+\.md$/,
	// Not all of training/: its keywords.txt is what the voice binary listens for.
	/^training\/.+\.md$/,
	// Read again when the new code goes in (lib/hotUpgrade.ts).
	/^data\/lang\/\w+\.json$/,
	/^data\/settingSchema\.json$/,
];

/** Why a changed file needs a restart, or null when it does not. Rust is asked about apart. */
export function outside(file: string): string | null {
	if (SUPERVISOR_FILES.some((own) => (own.endsWith("/") ? file.startsWith(own) : file === own))) {
		return `the supervisor changed (${file})`;
	}
	if (file.startsWith("rust/") || NO_MATTER.some((pattern) => pattern.test(file))) return null;
	if (file === "bun.lock" || file === "package.json") return `the packages changed (${file})`;
	return `${file} changed`;
}

/** Tells one build from another: a digest of the compiled code in `dist`, or null without any. */
export function buildDigest(dist: string): string | null {
	if (!existsSync(dist)) return null;
	const hash = createHash("sha256");
	for (const name of readdirSync(dist, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".js")).sort()) {
		hash.update(`${name}\0`).update(readFileSync(join(dist, name))).update("\0");
	}
	return hash.digest("hex");
}

/** The build the bot has in memory: the one it started from, or took in since. */
let running: string | null = null;

/** Called by the supervisor right before it starts the bot, and after each live swap. */
export function noteRunningBuild(live: string) {
	running = buildDigest(join(live, "dist"));
}

/**
 * Why the files in `live` do not say what the bot runs, or null when they do.
 * Someone may have built there by hand without a restart. `builtOn` is the
 * build a release was compared with.
 */
export function changedByHand(live: string, builtOn = running): string | null {
	if (!running) return "what runs now is not known";
	return builtOn === running && buildDigest(join(live, "dist")) === running ? null : "the running build was changed by hand";
}

/** Whether AMHRA_HOT_UPGRADE turns this off. */
export const turnedOff = () => (process.env.AMHRA_HOT_UPGRADE === "0" ? "AMHRA_HOT_UPGRADE is 0" : null);

/**
 * Compares the two builds in a process of its own: the TypeScript parser takes
 * memory the supervisor, which runs for months, would never give back.
 */
async function compare(live: string, next: string): Promise<HotPlan> {
	const { code, out, err } = await capture(process.execPath, [join(__dirname, "hotPlan.ts"), live, next], process.cwd());
	if (code !== 0) throw new Error(err.slice(-300) || `it exited ${code}`);
	return JSON.parse(out) as HotPlan;
}

async function decide(dir: string, live: string, from: string | null, to: string): Promise<HotPlan> {
	const no = (reason: string): HotPlan => ({ hot: false, reason });
	const not = turnedOff() ?? changedByHand(live);
	if (not) return no(not);
	if (!from || !(await gitOk(dir, "cat-file", "-e", `${from}^{commit}`))) return no("what runs now is not known");
	const { code, raw } = await capture("git", ["diff", "--name-only", "--no-renames", "-z", from, to], dir);
	if (code !== 0) return no("the two versions could not be compared");
	for (const file of raw.split("\0").filter(Boolean)) {
		const reason = outside(file);
		if (reason) return no(reason);
	}
	// The Rust binaries in use may be newer than the rest (lib/nativeUpgrade.ts).
	const native = activeNative()?.sha ?? from;
	if (!(await gitOk(dir, "diff", "--quiet", native, to, "--", "rust/"))) return no("the Rust code changed");
	return compare(join(live, "dist"), join(dir, "dist"));
}

/**
 * Decides, and copies the new code to where the bot reads it from: the staging
 * folder may be building the next release by then. Never throws.
 */
export async function stageHot(
	dir: string,
	live: string,
	from: string | null,
	to: string,
): Promise<{ hot: HotRelease } | { hot?: undefined; restartReason: string }> {
	try {
		const home = hotHome();
		// The bot may start again while this compares.
		const build = running;
		if (existsSync(home)) for (const name of readdirSync(home)) rmSync(join(home, name), { recursive: true, force: true });
		const plan = await decide(dir, live, from, to);
		if (!plan.hot) return { restartReason: plan.reason };
		const out = join(home, to);
		for (const path of [...plan.replace, ...plan.add]) copy(join(dir, "dist", path), join(out, path));
		return { hot: { basedOn: from!, build: build!, dir: out, replace: plan.replace, add: plan.add } };
	} catch (error) {
		log(`Could not tell whether it can go in without a restart: ${(error as Error).message}`);
		return { restartReason: "it could not be compared with what runs now" };
	}
}
