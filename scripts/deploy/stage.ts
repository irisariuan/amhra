import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readDeployState, updateDeployState } from "../../lib/deploy";
import { recordDeployEvent } from "../../lib/deployHistory";
import { versionLabel } from "../../lib/version";
import {
	type GithubRelease,
	type ReleaseManifest,
	decideStage,
	download,
	latestRelease,
	nativeAssetName,
	readManifest,
} from "./releases";
import { movedByHand, nativeFiles } from "./apply";
import { stageHot } from "./hot";
import {
	StepError,
	copy,
	git,
	gitOk,
	log,
	nativeHome,
	repoName,
	run,
	stagingDir,
} from "./shell";

/**
 * Builds the newest release in a staging clone, beside the live checkout.
 *
 * Nothing here touches the running bot. When it finishes, the release is
 * recorded as pending and the bot decides when to apply it (lib/autoUpgrade.ts).
 * Run by the supervisor every few minutes, or by hand:
 *
 *     bun scripts/deploy/stage.ts
 *
 * The Rust binaries come from the release when CI built them for this machine.
 * Set AMHRA_BUILD_RUST=local to build them here instead, with the cargo features
 * in AMHRA_CARGO_FEATURES (such as `amhra-sidecar/shared-onnxruntime`).
 */

const sha256 = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");

function verified(manifest: ReleaseManifest, name: string, bytes: Uint8Array) {
	const expected = manifest.assets[name];
	if (!expected) throw new StepError("verify", `${name} is not in the manifest`);
	if (sha256(bytes) !== expected) {
		throw new StepError("verify", `${name} does not match its checksum`);
	}
	return bytes;
}

async function checkout(dir: string, manifest: ReleaseManifest, liveSha: string | null) {
	if (!existsSync(join(dir, ".git"))) {
		rmSync(dir, { recursive: true, force: true });
		mkdirSync(dir, { recursive: true });
		await run("clone", "git", ["clone", "--quiet", `https://github.com/${repoName()}.git`, dir], dir);
	}
	await run("fetch", "git", ["fetch", "--quiet", "--tags", "origin", "main"], dir);
	// The release says it came from main; check that rather than trust it.
	if (!(await gitOk(dir, "merge-base", "--is-ancestor", manifest.sha, "origin/main"))) {
		throw new StepError("verify", `${manifest.sha} is not on main`);
	}
	// Never go backwards: a release that is not ahead of what runs is ignored.
	if (liveSha && (await gitOk(dir, "cat-file", "-e", `${liveSha}^{commit}`))) {
		if (!(await gitOk(dir, "merge-base", "--is-ancestor", liveSha, manifest.sha))) {
			throw new StepError("verify", `${manifest.sha} is not newer than ${liveSha}`);
		}
	}
	await run("checkout", "git", ["-c", "advice.detachedHead=false", "checkout", "--quiet", "--force", "--detach", manifest.sha], dir);
	// Keep the caches that make the next build quick; everything else goes.
	await run("clean", "git", ["clean", "-ffdxq", "-e", "rust/target", "-e", "node_modules"], dir);
}

async function nativeBinaries(dir: string, release: GithubRelease, manifest: ReleaseManifest) {
	const name = nativeAssetName();
	const asset = release.assets.find((a) => a.name === name);
	if (process.env.AMHRA_BUILD_RUST !== "local" && asset) {
		const bytes = verified(manifest, name, await download(asset).catch((e) => {
			throw new StepError("download", (e as Error).message);
		}));
		const out = join(dir, "rust", "target", "release");
		mkdirSync(out, { recursive: true });
		const archive = join(dir, "rust", "target", name);
		writeFileSync(archive, bytes);
		await run("native", "tar", ["-xzf", archive, "-C", out], dir);
		rmSync(archive);
		log(`Using the Rust binaries CI built (${name})`);
		return;
	}
	log(asset ? "Building the Rust binaries here, as asked" : `No ${name} on the release; building the Rust binaries here`);
	const features = process.env.AMHRA_CARGO_FEATURES;
	await run("native", "cargo", [
		"build", "--release", "--locked", "--manifest-path", "rust/Cargo.toml",
		...(features ? ["--features", features] : []),
	], dir);
}

/**
 * Why this release cannot go live without a person, if it cannot. A changed
 * schema needs `prisma db push`, which can drop data, so it is left to them.
 */
async function manualReason(dir: string, from: string | null, to: string): Promise<string | undefined> {
	if (!from || !(await gitOk(dir, "cat-file", "-e", `${from}^{commit}`))) return undefined;
	const same = await gitOk(dir, "diff", "--quiet", from, to, "--", "prisma/schema.prisma");
	return same ? undefined : "the database schema changed, so run `bunx prisma db push` after it is applied";
}

/**
 * Whether the release's Rust binaries can run under the code running now, so
 * the bot can move servers onto them one at a time without restarting. Only
 * when Rust changed, and neither the protocol module nor its generated
 * bindings did: then the TypeScript side has nothing new to say to it.
 */
export async function nativeFits(dir: string, from: string | null, to: string): Promise<boolean> {
	if (!from || !(await gitOk(dir, "cat-file", "-e", `${from}^{commit}`))) return false;
	const rustSame = await gitOk(dir, "diff", "--quiet", from, to, "--", "rust/");
	if (rustSame) return false;
	// Anything outside rust/ changed too: the old code would drive a new
	// amhra-fetch whose command line or output may have moved on.
	const restSame = await gitOk(dir, "diff", "--quiet", from, to, "--", ".", ":(exclude)rust/");
	if (!restSame) return false;
	return gitOk(
		dir, "diff", "--quiet", from, to, "--",
		"rust/amhra-sidecar/bindings", "rust/amhra-sidecar/src/protocol.rs",
		"rust/amhra-fleet/bindings", "rust/amhra-fleet/src/protocol.rs",
	);
}

/**
 * Copies the release's binaries to their own directory and records them, when
 * they fit (`nativeFits`). Directories nothing points at any more go.
 */
async function stageNative(dir: string, liveSha: string | null, sha: string) {
	const fits = await nativeFits(dir, liveSha, sha);
	const home = nativeHome();
	if (fits && liveSha) {
		const out = join(home, sha);
		for (const name of nativeFiles(dir)) {
			copy(join(dir, "rust", "target", "release", name), join(out, name));
		}
		updateDeployState((s) => ({ ...s, nativeStaged: { sha, dir: out, basedOn: liveSha } }));
		log(`Its Rust binaries fit the running code: servers will move to them one at a time`);
	}
	const s = readDeployState();
	// The previous build too: a new one that crashes goes back to it.
	const keep = new Set([s?.native?.sha, s?.nativeStaged?.sha, s?.previousNative?.sha]);
	if (!existsSync(home)) return;
	for (const name of readdirSync(home)) {
		if (!keep.has(name)) rmSync(join(home, name), { recursive: true, force: true });
	}
}

export type StageResult =
	| { outcome: "none" | "running" | "staged" | "failed"; sha?: string }
	| { outcome: "built"; sha: string }
	| { outcome: "unreachable"; error: string };

/**
 * What the live checkout really holds: someone may have moved it by hand (a
 * `git pull`) since the last apply. Only its source moved, so that is noted
 * apart from `applied` (`movedByHand`). A release the checkout is exactly at
 * is staged, so its built code catches up; one the checkout went past is not
 * staged, as it could only go backwards. Returns the live HEAD (null when it
 * cannot be read), and why the release is not staged, if it is not.
 */
export async function catchUpToLiveHead(
	live: string,
	manifest: ReleaseManifest,
): Promise<{ head: string | null; outcome?: "running" | "staged" | "failed" }> {
	const head = await git(live, "rev-parse", "HEAD").catch(() => null);
	const known = readDeployState();
	if (head && head !== (known?.liveHead?.sha ?? known?.applied?.sha)) movedByHand(head);
	const decision = decideStage(readDeployState(), manifest);
	if (!decision.stage) return { head, outcome: decision.reason };
	// A checkout pulled by hand to exactly this release still runs the old
	// built code: build the release and apply it, which only swaps the built
	// output in. Only a checkout pulled past the release (to commits it does
	// not have) skips it, as applying it would go backwards.
	if (
		head &&
		head !== manifest.sha &&
		(await gitOk(live, "merge-base", "--is-ancestor", manifest.sha, "HEAD"))
	) {
		movedByHand(head, manifest);
		return { head, outcome: "running" };
	}
	return { head };
}

/** Checks for a new release and builds it. Never throws: failures are recorded. */
export async function stageLatest(live = process.cwd()): Promise<StageResult> {
	let release: GithubRelease | null;
	let manifest: ReleaseManifest;
	try {
		release = await latestRelease(repoName());
		if (!release) return { outcome: "none" };
		manifest = await readManifest(release);
	} catch (error) {
		// Offline, rate limited, GitHub down: try again next time.
		log(`Could not read the latest release: ${(error as Error).message}`);
		return { outcome: "unreachable", error: (error as Error).message };
	}

	const { head, outcome } = await catchUpToLiveHead(live, manifest);
	if (outcome) return { outcome, sha: manifest.sha };
	const state = readDeployState();

	const dir = stagingDir();
	// Where the source is, so the release is newer than it and can be applied.
	const liveSha = head ?? state?.applied?.sha ?? null;
	// What the built code (and the running Rust binaries) came from.
	const builtSha = state?.applied?.sha ?? liveSha;
	log(`Staging ${versionLabel(manifest.sha, manifest.tag)}: ${manifest.subject}`);
	// The release staged earlier is about to be overwritten in this directory,
	// so it must not be applied while this one builds.
	updateDeployState((s) => ({
		...s,
		pending: undefined,
		staging: { sha: manifest.sha, tag: manifest.tag, startedAt: new Date().toISOString() },
	}));
	try {
		await checkout(dir, manifest, liveSha);
		await nativeBinaries(dir, release, manifest);
		await run("install", "bun", ["install", "--frozen-lockfile"], dir);
		// Generating only reads the schema; no database is reached.
		await run("prisma", "bunx", ["prisma", "generate"], dir);
		await run("build", "bunx", ["tsc"], dir);
		// CI ran these on Linux. Running them again here catches what only
		// breaks on this machine, before the bot is stopped for it.
		if (process.env.AMHRA_STAGE_TESTS !== "0") {
			await run("test", "bun", ["test", "test/"], dir);
		}
		const head = await git(dir, "rev-parse", "HEAD");
		if (head !== manifest.sha) throw new StepError("verify", `staging is at ${head}`);
		const manual = await manualReason(dir, builtSha, manifest.sha);
		const how = await stageHot(dir, live, builtSha, manifest.sha);
		updateDeployState((s) => ({
			...s,
			staging: undefined,
			pending: {
				sha: manifest.sha,
				subject: manifest.subject,
				builtAt: new Date().toISOString(),
				tag: manifest.tag,
				...(manual ? { manualReason: manual } : {}),
				...how,
			},
		}));
		log(`Staged ${versionLabel(manifest.sha, manifest.tag)}${manual ? `; it needs an admin: ${manual}` : ""}`);
		const restart = how.hot ? "goes in without a restart" : `needs a restart: ${how.restartReason}`;
		if (!manual) log(`It ${restart}`);
		recordDeployEvent({
			kind: "staged",
			sha: manifest.sha,
			tag: manifest.tag,
			subject: manifest.subject,
			detail: (manual ?? restart).slice(0, 300),
		});
		// The release itself is fine; only the side copy failed.
		await stageNative(dir, builtSha, manifest.sha).catch((e) => log(`Rust binaries not staged: ${e}`));
		return { outcome: "built", sha: manifest.sha };
	} catch (error) {
		const step = error instanceof StepError ? error.step : "stage";
		log(`Staging ${versionLabel(manifest.sha, manifest.tag)} failed at ${step}: ${(error as Error).message}`);
		// Network and install blips say nothing about the release: try it again
		// next time rather than mark it failed for good.
		const transient = ["clone", "fetch", "install", "download"].includes(step);
		// A blip is retried next round; only a real failure goes in the history.
		if (!transient) {
			recordDeployEvent({
				kind: "stage-failed",
				sha: manifest.sha,
				tag: manifest.tag,
				subject: manifest.subject,
				step,
				detail: String((error as Error)?.message ?? error).slice(0, 300),
			});
		}
		updateDeployState((s) => ({
			...s,
			// A pending release staged earlier was in this directory, which now
			// holds a half-built tree: it cannot be applied any more.
			pending: undefined,
			staging: undefined,
			...(transient ? {} : { failed: { sha: manifest.sha, failedAt: new Date().toISOString(), step } }),
		}));
		return { outcome: "failed", sha: manifest.sha };
	}
}

if (require.main === module) {
	// The folder it runs in is taken as the live checkout, whose HEAD goes in
	// the state file: refuse any folder but the checkout this script is in.
	const live = process.cwd();
	const root = join(__dirname, "..", "..");
	if (realpathSync(live) !== realpathSync(root) || (existsSync(stagingDir()) && realpathSync(root) === realpathSync(stagingDir()))) {
		log(`Run this from the bot's live checkout (cd there, then \`bun scripts/deploy/stage.ts\`), not ${live}`);
		process.exit(1);
	}
	stageLatest(live).then((result) => {
		log(`Result: ${JSON.stringify(result)}`);
		process.exit(result.outcome === "failed" ? 1 : 0);
	});
}
