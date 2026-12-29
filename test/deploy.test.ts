import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type DeployState,
	handPulled,
	pendingRelease,
	readDeployState,
	requestApply,
	requestRestart,
	standingFailure,
	updateDeployState,
	writeDeployState,
} from "../lib/deploy";
import { readDeployHistory } from "../lib/deployHistory";
import { applyPending, nativeFiles, rollBack } from "../scripts/deploy/apply";
import {
	type ReleaseManifest,
	decideStage,
	download,
	isManifest,
	latestRelease,
	nativeAssetName,
} from "../scripts/deploy/releases";
import { catchUpToLiveHead } from "../scripts/deploy/stage";

/**
 * The deploy loop's moving parts: the state file the bot and the supervisor
 * share, which releases get staged, and the swap into the live checkout and
 * back out of it, on real git repositories in a temporary directory.
 */

let root: string;
const saved = { ...process.env };

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "amhra-deploy-"));
	process.env.AMHRA_DEPLOY_STATE = join(root, "home", "state.json");
	process.env.AMHRA_DEPLOY_HOME = join(root, "home");
	process.env.AMHRA_STAGING = join(root, "staging");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	process.env = { ...saved };
});

const sha = (c: string) => c.repeat(40);

function manifest(over: Partial<ReleaseManifest> = {}): ReleaseManifest {
	return {
		sha: sha("b"),
		subject: "Fix the thing",
		tag: "build-2",
		run: "https://github.com/irisariuan/amhra/actions/runs/1",
		builtAt: "2026-12-11T00:00:00.000Z",
		assets: { [nativeAssetName("darwin", "arm64")]: "0".repeat(64) },
		...over,
	};
}

describe("the state file", () => {
	test("is absent on a checkout the supervisor never ran", () => {
		expect(readDeployState()).toBeNull();
		expect(pendingRelease()).toBeNull();
		expect(requestApply()).toBeNull();
	});

	test("asking to apply flags the pending release and keeps the rest", () => {
		const state: DeployState = {
			applied: { sha: sha("a"), appliedAt: "x" },
			pending: { sha: sha("b"), subject: "s", builtAt: "y" },
		};
		writeDeployState(state);
		expect(requestApply()?.sha).toBe(sha("b"));
		expect(readDeployState()).toEqual({ ...state, applyRequested: true });
	});

	test("a plain restart is told apart from an apply", () => {
		requestRestart();
		expect(readDeployState()).toEqual({ applyRequested: false });
	});

	test("leaves no temporary file behind", () => {
		writeDeployState({});
		const dir = join(root, "home");
		expect(spawnSync("ls", [dir]).stdout.toString().trim()).toBe("state.json\nstate.json.bak");
	});

	test("a damaged file is read and updated from its backup, and kept aside", () => {
		const path = process.env.AMHRA_DEPLOY_STATE as string;
		const state: DeployState = {
			applied: { sha: sha("a"), appliedAt: "x" },
			previous: { sha: sha("c") },
			pending: { sha: sha("b"), subject: "s", builtAt: "y" },
		};
		for (const damaged of ["", '{"applied": {"sha"', "null", "[]"]) {
			writeDeployState(state);
			writeFileSync(path, damaged);
			expect(readDeployState()).toEqual(state);
			updateDeployState((s) => ({ ...s, checkRequested: "now" }));
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ...state, checkRequested: "now" });
			expect(readFileSync(`${path}.damaged`, "utf8")).toBe(damaged);
		}
	});

	test("a damaged file without a usable backup starts over, but is kept aside", () => {
		const path = process.env.AMHRA_DEPLOY_STATE as string;
		mkdirSync(join(root, "home"), { recursive: true });
		writeFileSync(path, "{ broken");
		writeFileSync(`${path}.bak`, "also broken");
		expect(readDeployState()).toBeNull();
		expect(updateDeployState((s) => ({ ...s, checkRequested: "now" }))).toEqual({ checkRequested: "now" });
		expect(readFileSync(`${path}.damaged`, "utf8")).toBe("{ broken");
	});

	test("a file that cannot be read at all is not written over", () => {
		const path = process.env.AMHRA_DEPLOY_STATE as string;
		mkdirSync(path, { recursive: true });
		expect(() => updateDeployState((s) => s)).toThrow();
		expect(existsSync(`${path}.lock`)).toBe(false);
	});

	test("a deleted state file means no state, whatever the backup says", () => {
		writeDeployState({ applied: { sha: sha("a"), appliedAt: "x" } });
		rmSync(process.env.AMHRA_DEPLOY_STATE as string);
		expect(readDeployState()).toBeNull();
		expect(updateDeployState((s) => s)).toEqual({});
	});

	test("an update takes the lock and gives it back", () => {
		updateDeployState((s) => ({ ...s, checkRequested: "x" }));
		expect(existsSync(join(root, "home", "state.json.lock"))).toBe(false);
		expect(readDeployState()?.checkRequested).toBe("x");
	});

	test("an update gives the lock back even when the change throws", () => {
		expect(() =>
			updateDeployState(() => {
				throw new Error("boom");
			}),
		).toThrow("boom");
		expect(existsSync(join(root, "home", "state.json.lock"))).toBe(false);
	});

	test("a lock left by a dead process is taken over", () => {
		const lock = join(root, "home", "state.json.lock");
		mkdirSync(join(root, "home"), { recursive: true });
		writeFileSync(lock, "");
		const old = new Date(Date.now() - 120_000);
		utimesSync(lock, old, old);
		updateDeployState((s) => ({ ...s, checkRequested: "y" }));
		expect(readDeployState()?.checkRequested).toBe("y");
	});

	test("a lock whose owner died is taken over at once", () => {
		const dead = spawnSync("true").pid;
		mkdirSync(join(root, "home"), { recursive: true });
		writeFileSync(join(root, "home", "state.json.lock"), `${dead}:x`);
		const started = Date.now();
		updateDeployState((s) => ({ ...s, checkRequested: "z" }));
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(readDeployState()?.checkRequested).toBe("z");
		expect(existsSync(join(root, "home", "state.json.lock"))).toBe(false);
	});

	test("an empty lock that is not brand new is taken over", () => {
		const lock = join(root, "home", "state.json.lock");
		mkdirSync(join(root, "home"), { recursive: true });
		writeFileSync(lock, "");
		const old = new Date(Date.now() - 5_000);
		utimesSync(lock, old, old);
		const started = Date.now();
		updateDeployState((s) => ({ ...s, checkRequested: "e" }));
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(readDeployState()?.checkRequested).toBe("e");
	});

	test("a lock held by a live process is waited for, then given up on", () => {
		mkdirSync(join(root, "home"), { recursive: true });
		writeFileSync(join(root, "home", "state.json.lock"), `${process.pid}:other`);
		expect(() => updateDeployState((s) => s)).toThrow("stayed locked");
		// Someone else's lock is never removed.
		expect(readFileSync(join(root, "home", "state.json.lock"), "utf8")).toBe(`${process.pid}:other`);
	}, 10_000);

	test("two processes updating at once lose neither change", () => {
		// Each child adds 50 entries one update at a time; with no lock some
		// read-modify-writes overlap and entries go missing.
		const script = `
			const { updateDeployState } = await import(${JSON.stringify(join(import.meta.dir, "../lib/deploy.ts"))});
			for (let i = 0; i < 50; i++) {
				updateDeployState((s) => ({ ...s, failed: { sha: String(Number(s.failed?.sha ?? 0) + 1), failedAt: "", step: "" } }));
			}`;
		const env = { ...process.env };
		const children = [0, 1].map(() =>
			Bun.spawn(["bun", "-e", script], { env, stdout: "inherit", stderr: "inherit" }),
		);
		return Promise.all(children.map((c) => c.exited)).then((codes) => {
			expect(codes).toEqual([0, 0]);
			expect(readDeployState()?.failed?.sha).toBe("100");
		});
	});
});

describe("GitHub calls", () => {
	test("give up on a hung connection instead of waiting for ever", async () => {
		const real = globalThis.fetch;
		const signals: (AbortSignal | null | undefined)[] = [];
		globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
			signals.push(init?.signal);
			return new Promise(() => {});
		}) as typeof fetch;
		try {
			void latestRelease("a/b");
			void download({ name: "x", browser_download_url: "https://example.com/x" } as never);
			expect(signals).toHaveLength(2);
			for (const signal of signals) expect(signal).toBeInstanceOf(AbortSignal);
		} finally {
			globalThis.fetch = real;
		}
	});
});

describe("which release to stage", () => {
	test("a new one", () => {
		expect(decideStage({ applied: { sha: sha("a"), appliedAt: "" } }, manifest())).toEqual({ stage: true });
		expect(decideStage(null, manifest())).toEqual({ stage: true });
	});
	test("not the one running", () => {
		expect(decideStage({ applied: { sha: sha("b"), appliedAt: "" } }, manifest())).toEqual({ stage: false, reason: "running" });
	});
	test("not one already staged", () => {
		expect(decideStage({ pending: { sha: sha("b"), subject: "", builtAt: "" } }, manifest())).toEqual({ stage: false, reason: "staged" });
	});
	test("not one that already failed here", () => {
		expect(decideStage({ failed: { sha: sha("b"), failedAt: "", step: "test" } }, manifest())).toEqual({ stage: false, reason: "failed" });
	});
});

describe("a release manifest", () => {
	test("is accepted as CI writes it", () => {
		expect(isManifest(manifest())).toBe(true);
	});
	test("is refused with a short commit or a bad checksum", () => {
		expect(isManifest(manifest({ sha: "abc" }))).toBe(false);
		expect(isManifest(manifest({ assets: { x: "nope" } }))).toBe(false);
		expect(isManifest(null)).toBe(false);
	});
	test("names the binaries for a platform the way CI uploads them", () => {
		expect(nativeAssetName("darwin", "arm64")).toBe("amhra-native-darwin-arm64.tar.gz");
		expect(nativeAssetName("linux", "x64")).toBe("amhra-native-linux-x64.tar.gz");
	});
});

describe("swapping a release in and out", () => {
	const env = {
		...process.env,
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@t",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@t",
	};
	function git(cwd: string, ...args: string[]): string {
		const out = spawnSync("git", args, { cwd, env });
		if (out.status !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr}`);
		return out.stdout.toString().trim();
	}
	function commit(cwd: string, file: string, text: string): string {
		writeFileSync(join(cwd, file), text);
		git(cwd, "add", file);
		git(cwd, "commit", "-q", "-m", text);
		return git(cwd, "rev-parse", "HEAD");
	}
	function built(dir: string, label: string) {
		for (const d of ["dist", "node_modules", "rust/target/release"]) {
			mkdirSync(join(dir, d), { recursive: true });
		}
		writeFileSync(join(dir, "dist", "index.js"), label);
		writeFileSync(join(dir, "node_modules", "mod.js"), label);
		writeFileSync(join(dir, "rust/target/release/amhra-sidecar"), label);
		writeFileSync(join(dir, "rust/target/release/amhra-sidecar.d"), label);
	}
	const read = (path: string) => readFileSync(path, "utf8");

	let origin: string;
	let live: string;
	let staging: string;
	let first: string;
	let second: string;

	beforeEach(() => {
		origin = join(root, "origin");
		live = join(root, "live");
		staging = join(root, "staging");
		mkdirSync(origin);
		git(origin, "init", "-q", "-b", "main");
		writeFileSync(join(origin, ".gitignore"), "dist\nnode_modules\nrust/target\n");
		git(origin, "add", ".gitignore");
		first = commit(origin, "code.ts", "one");
		git(root, "clone", "-q", origin, live);
		built(live, "old");
		second = commit(origin, "code.ts", "two");
		git(root, "clone", "-q", origin, staging);
		git(staging, "checkout", "-q", "--detach", second);
		built(staging, "new");
		writeDeployState({
			applied: { sha: first, appliedAt: "" },
			pending: { sha: second, subject: "two", builtAt: "" },
			applyRequested: true,
		});
	});

	test("finds only the binaries, not cargo's other output", () => {
		expect(nativeFiles(staging)).toEqual(["amhra-sidecar"]);
	});

	test("applies: source, build output and binaries all move to the release", async () => {
		expect(await applyPending(live)).toBe(second);
		expect(git(live, "rev-parse", "HEAD")).toBe(second);
		expect(read(join(live, "code.ts"))).toBe("two");
		expect(read(join(live, "dist/index.js"))).toBe("new");
		expect(read(join(live, "node_modules/mod.js"))).toBe("new");
		expect(read(join(live, "rust/target/release/amhra-sidecar"))).toBe("new");
		expect(readDeployState()).toMatchObject({
			applied: { sha: second },
			previous: { sha: first },
		});
		expect(readDeployState()?.pending).toBeUndefined();
		expect(readDeployState()?.applyRequested).toBeUndefined();
		expect(readDeployHistory()[0]).toMatchObject({ kind: "applied", sha: second, from: first });
	});

	test("rolls back to exactly what ran before, and remembers the failure", async () => {
		await applyPending(live);
		expect(await rollBack(live)).toBe(true);
		expect(git(live, "rev-parse", "HEAD")).toBe(first);
		expect(read(join(live, "code.ts"))).toBe("one");
		expect(read(join(live, "dist/index.js"))).toBe("old");
		expect(read(join(live, "node_modules/mod.js"))).toBe("old");
		expect(read(join(live, "rust/target/release/amhra-sidecar"))).toBe("old");
		expect(readDeployState()).toMatchObject({
			applied: { sha: first },
			failed: { sha: second, step: "startup" },
		});
		// Going back is not a later release: the failure still shows.
		expect(standingFailure(readDeployState())?.sha).toBe(second);
		expect(decideStage(readDeployState(), manifest({ sha: second }))).toEqual({ stage: false, reason: "failed" });
		expect(readDeployHistory().map((e) => e.kind)).toEqual(["rolled-back", "applied"]);
	});

	test("refuses a staging clone that holds some other commit, touching nothing", async () => {
		git(staging, "checkout", "-q", "--detach", first);
		expect(await applyPending(live)).toBeNull();
		expect(git(live, "rev-parse", "HEAD")).toBe(first);
		expect(read(join(live, "dist/index.js"))).toBe("old");
		expect(readDeployState()).toMatchObject({ failed: { sha: second, step: "apply" } });
		expect(readDeployHistory()[0]).toMatchObject({ kind: "apply-failed", sha: second, step: "apply" });
	});

	test("skips a release the live checkout was already pulled past by hand", async () => {
		const third = commit(origin, "code.ts", "three");
		git(live, "pull", "-q", "--ff-only");
		writeDeployState({
			applied: { sha: first, appliedAt: "" },
			previous: { sha: first },
			pending: { sha: second, subject: "two", builtAt: "" },
			applyRequested: true,
		});
		expect(await applyPending(live)).toBeNull();
		expect(git(live, "rev-parse", "HEAD")).toBe(third);
		expect(read(join(live, "dist/index.js"))).toBe("old");
		const state = readDeployState();
		// Only the source moved: the built code is still the last apply's.
		expect(state?.applied?.sha).toBe(first);
		expect(state?.previous).toEqual({ sha: first });
		expect(state?.liveHead).toMatchObject({ sha: third, skipped: [second] });
		expect(handPulled(state)).toMatchObject({ sha: third, builtFrom: first });
		expect(state?.failed).toBeUndefined();
		expect(state?.pending).toBeUndefined();
		expect(state?.applyRequested).toBeUndefined();
		expect(readDeployHistory().map((e) => [e.kind, e.sha])).toEqual([["skipped", second]]);
	});

	test("staging notes a hand pull past the release once, and leaves the built code's state", async () => {
		const third = commit(origin, "code.ts", "three");
		git(live, "pull", "-q", "--ff-only");
		const native = { sha: second, dir: "/n", basedOn: first };
		writeDeployState({
			applied: { sha: first, appliedAt: "" },
			previous: { sha: first },
			nativeStaged: native,
		});
		const release = manifest({ sha: second, tag: "build-164" });
		expect(await catchUpToLiveHead(live, release)).toEqual({ head: third, outcome: "running" });
		expect(await catchUpToLiveHead(live, release)).toEqual({ head: third, outcome: "running" });
		const state = readDeployState();
		expect(state).toMatchObject({
			applied: { sha: first },
			previous: { sha: first },
			nativeStaged: native,
			liveHead: { sha: third, skipped: [second] },
		});
		const history = readDeployHistory();
		expect(history).toHaveLength(1);
		expect(history[0]).toMatchObject({ kind: "skipped", sha: second, tag: "build-164" });
	});

	test("a checkout pulled by hand to exactly the release still gets its built code", async () => {
		git(live, "pull", "-q", "--ff-only");
		writeDeployState({ applied: { sha: first, appliedAt: "" } });
		const release = manifest({ sha: second, tag: "build-212" });
		// Staged, not skipped: the source is there but dist and the binaries are not.
		expect(await catchUpToLiveHead(live, release)).toEqual({ head: second });
		expect(readDeployState()?.liveHead).toMatchObject({ sha: second, skipped: [] });
		expect(readDeployHistory()).toEqual([]);

		writeDeployState({
			...readDeployState(),
			pending: { sha: second, subject: "two", builtAt: "", tag: "build-212" },
			applyRequested: true,
		});
		expect(await applyPending(live)).toBe(second);
		expect(git(live, "rev-parse", "HEAD")).toBe(second);
		expect(read(join(live, "dist/index.js"))).toBe("new");
		expect(read(join(live, "rust/target/release/amhra-sidecar"))).toBe("new");
		const state = readDeployState();
		expect(state).toMatchObject({ applied: { sha: second }, previous: { sha: first } });
		expect(state?.liveHead).toBeUndefined();
		expect(handPulled(state)).toBeNull();
		expect(readDeployHistory()[0]).toMatchObject({ kind: "applied", sha: second, from: first });

		// A rollback puts back the build that ran before, with its own source.
		expect(await rollBack(live)).toBe(true);
		expect(git(live, "rev-parse", "HEAD")).toBe(first);
		expect(read(join(live, "dist/index.js"))).toBe("old");
		expect(readDeployState()).toMatchObject({ applied: { sha: first }, failed: { sha: second } });
	});

	test("staging goes ahead with a release the live checkout does not have yet", async () => {
		writeDeployState({ applied: { sha: first, appliedAt: "" } });
		expect(await catchUpToLiveHead(live, manifest({ sha: second }))).toEqual({ head: first });
		expect(readDeployState()?.liveHead).toBeUndefined();
		expect(readDeployHistory()).toEqual([]);
	});

	test("staging forgets a hand pull once the checkout is back at the last apply", async () => {
		writeDeployState({
			applied: { sha: first, appliedAt: "" },
			liveHead: { sha: second, seenAt: "" },
		});
		expect(await catchUpToLiveHead(live, manifest({ sha: second }))).toEqual({ head: first });
		expect(readDeployState()?.liveHead).toBeUndefined();
	});

	test("a file edited on the host does not keep the release out; the edit goes to a stash", async () => {
		writeFileSync(join(live, "code.ts"), "edited here");
		// An edit the release does not touch stays where it is.
		writeFileSync(join(live, ".gitignore"), "dist\nnode_modules\nrust/target\nmine\n");
		expect(await applyPending(live)).toBe(second);
		expect(read(join(live, "code.ts"))).toBe("two");
		expect(read(join(live, "dist/index.js"))).toBe("new");
		expect(read(join(live, ".gitignore"))).toContain("mine");
		expect(git(live, "stash", "show", "-p", "stash@{0}")).toContain("edited here");
		expect(readDeployHistory()[0]).toMatchObject({ kind: "applied", detail: expect.stringContaining("code.ts") });
	});

	test("a new file on the host in the way of the release's own is put aside too", async () => {
		const third = commit(origin, "added file.ts", "from the release");
		git(staging, "fetch", "-q", "origin");
		git(staging, "checkout", "-q", "--detach", third);
		writeDeployState({
			applied: { sha: first, appliedAt: "" },
			pending: { sha: third, subject: "three", builtAt: "" },
		});
		writeFileSync(join(live, "added file.ts"), "mine");
		writeFileSync(join(live, "notes.txt"), "keep");
		expect(await applyPending(live)).toBe(third);
		expect(read(join(live, "added file.ts"))).toBe("from the release");
		expect(read(join(live, "notes.txt"))).toBe("keep");
		expect(git(live, "show", "stash@{0}^3:added file.ts")).toBe("mine");
	});

	test("when git still refuses, the edits come back and the history has its reason", async () => {
		writeFileSync(join(live, "code.ts"), "edited here");
		writeFileSync(join(live, ".gitignore"), "dist\nnode_modules\nrust/target\nmine\n");
		// Git refuses to move a branch whose lock file is there.
		const lock = join(live, ".git/refs/heads/main.lock");
		writeFileSync(lock, "");
		expect(await applyPending(live)).toBeNull();
		rmSync(lock);
		expect(git(live, "rev-parse", "HEAD")).toBe(first);
		expect(read(join(live, "code.ts"))).toBe("edited here");
		expect(git(live, "status", "--short").split("\n").map((l) => l.trim())).toEqual(["M .gitignore", "M code.ts"]);
		expect(git(live, "stash", "list")).toBe("");
		expect(read(join(live, "dist/index.js"))).toBe("old");
		expect(readDeployHistory()[0]).toMatchObject({ kind: "apply-failed", detail: expect.stringContaining("lock") });
	});

	test("an edit comes back when something else is in the release's way", async () => {
		// The release adds a file where the host has a directory: git refuses
		// the merge, and refuses to undo it for the same reason.
		const third = commit(origin, "notes", "from the release");
		git(staging, "fetch", "-q", "origin");
		git(staging, "checkout", "-q", "--detach", third);
		writeDeployState({
			applied: { sha: first, appliedAt: "" },
			pending: { sha: third, subject: "three", builtAt: "" },
		});
		mkdirSync(join(live, "notes"));
		writeFileSync(join(live, "notes/mine.txt"), "mine");
		writeFileSync(join(live, "code.ts"), "edited here");
		expect(await applyPending(live)).toBeNull();
		expect(read(join(live, "code.ts"))).toBe("edited here");
		expect(read(join(live, "notes/mine.txt"))).toBe("mine");
		expect(git(live, "stash", "list")).toBe("");
		expect(readDeployHistory()[0].detail).toContain("git merge failed");
	});

	test("an edit comes back when another file is staged, and an older stash stays", async () => {
		writeFileSync(join(live, "code.ts"), "older");
		git(live, "stash", "push", "-q", "-m", "someone's own");
		writeFileSync(join(live, "code.ts"), "edited here");
		writeFileSync(join(live, ".gitignore"), "dist\nnode_modules\nrust/target\nmine\n");
		git(live, "add", ".gitignore");
		writeFileSync(join(live, ".git/refs/heads/main.lock"), "");
		expect(await applyPending(live)).toBeNull();
		expect(read(join(live, "code.ts"))).toBe("edited here");
		expect(read(join(live, ".gitignore"))).toContain("mine");
		expect(git(live, "stash", "list")).toContain("someone's own");
		expect(git(live, "stash", "list").split("\n")).toHaveLength(1);
	});

	test("a release that turns a file into a folder goes in", async () => {
		git(origin, "rm", "-q", "code.ts");
		mkdirSync(join(origin, "code.ts"));
		const third = commit(origin, "code.ts/index.ts", "three");
		git(staging, "fetch", "-q", "origin");
		git(staging, "checkout", "-q", "--detach", third);
		writeDeployState({
			applied: { sha: first, appliedAt: "" },
			pending: { sha: third, subject: "three", builtAt: "" },
		});
		expect(await applyPending(live)).toBe(third);
		expect(read(join(live, "code.ts/index.ts"))).toBe("three");
		expect(git(live, "stash", "list")).toBe("");
	});

	test("an ignored folder where the release has a file is kept", async () => {
		const third = commit(origin, "models", "from the release");
		git(staging, "fetch", "-q", "origin");
		git(staging, "checkout", "-q", "--detach", third);
		writeDeployState({
			applied: { sha: first, appliedAt: "" },
			pending: { sha: third, subject: "three", builtAt: "" },
		});
		writeFileSync(join(live, ".git/info/exclude"), "models/\n");
		mkdirSync(join(live, "models"));
		writeFileSync(join(live, "models/big.bin"), "mine");
		expect(await applyPending(live)).toBeNull();
		expect(read(join(live, "models/big.bin"))).toBe("mine");
		expect(readDeployHistory()[0].detail).toContain("models");
	});

	test("a file removed with git rm does not keep the release out", async () => {
		git(live, "rm", "-q", "code.ts");
		expect(await applyPending(live)).toBe(second);
		expect(read(join(live, "code.ts"))).toBe("two");
	});

	test("an ignored file the release brings its own of is put aside, not written over", async () => {
		const third = commit(origin, " odd [name]*.txt", "from the release");
		git(staging, "fetch", "-q", "origin");
		git(staging, "checkout", "-q", "--detach", third);
		writeDeployState({
			applied: { sha: first, appliedAt: "" },
			pending: { sha: third, subject: "three", builtAt: "" },
		});
		writeFileSync(join(live, ".git/info/exclude"), "*.txt\n");
		writeFileSync(join(live, " odd [name]*.txt"), "mine");
		writeFileSync(join(live, "other.txt"), "keep");
		expect(await applyPending(live)).toBe(third);
		expect(read(join(live, " odd [name]*.txt"))).toBe("from the release");
		expect(read(join(live, "other.txt"))).toBe("keep");
		expect(existsSync(join(live, "node_modules/mod.js"))).toBe(true);
		expect(git(live, "show", "stash@{0}^3: odd [name]*.txt")).toBe("mine");
	});

	test("refuses to move a live checkout that has commits of its own", async () => {
		commit(live, "local.ts", "mine");
		expect(await applyPending(live)).toBeNull();
		expect(read(join(live, "dist/index.js"))).toBe("old");
		expect(existsSync(join(live, "local.ts"))).toBe(true);
	});
});
