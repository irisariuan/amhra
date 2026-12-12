import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDeployState, writeDeployState } from "../lib/deploy";
import { readDeployHistory } from "../lib/deployHistory";
import { dashboardDeploy } from "../lib/pipelineSummary";
import {
	DashboardRunner,
	applyDashboard,
	dashboardStagingDir,
	decideDashboard,
	rollBackDashboard,
	scrubbedEnv,
	stageFailedForGood,
} from "../scripts/deploy/dashboard";
import type { ReleaseManifest } from "../scripts/deploy/releases";

/**
 * The supervisor running the dashboard: which releases it takes, and the swap
 * of a built dashboard into the live checkout and back, on real git
 * repositories in a temporary directory.
 */

let root: string;
const saved = { ...process.env };
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "amhra-dash-"));
	process.env.AMHRA_DEPLOY_STATE = join(root, "home", "state.json");
	process.env.AMHRA_DEPLOY_HOME = join(root, "home");
	delete process.env.AMHRA_DEPLOY_HISTORY;
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	process.env = { ...saved };
});

const sha = (c: string) => c.repeat(40);
const manifest = (s: string): ReleaseManifest => ({ sha: s, subject: "x", tag: "build-2", run: "", builtAt: "", assets: {} });

describe("which dashboard release to take", () => {
	test("a new one, not the one running, not one that failed", () => {
		expect(decideDashboard(undefined, manifest(sha("a")))).toEqual({ stage: true });
		expect(decideDashboard({ applied: { sha: sha("a"), appliedAt: "" } }, manifest(sha("a")))).toEqual({ stage: false, reason: "running" });
		expect(decideDashboard({ failed: { sha: sha("a"), failedAt: "", step: "build" } }, manifest(sha("a")))).toEqual({ stage: false, reason: "failed" });
	});
});

describe("the CI/CD page's dashboard row", () => {
	test("says whether the supervisor runs it and how far behind it is", () => {
		const releases = [
			{ tag: "build-3", sha: sha("c"), title: "", url: "", publishedAt: null },
			{ tag: "build-2", sha: sha("b"), title: "", url: "", publishedAt: null },
		];
		const d = dashboardDeploy({ managed: true, releases, state: { dashboard: { applied: { sha: sha("b"), appliedAt: "t" } } } });
		expect(d).toMatchObject({ managed: true, behind: 1, running: { sha: sha("b") } });
		expect(dashboardDeploy({ managed: false, releases, state: null }).running.sha).toBeNull();
	});
});

describe("swapping a dashboard build in and out", () => {
	const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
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
		for (const d of [".next", "node_modules"]) mkdirSync(join(dir, d), { recursive: true });
		writeFileSync(join(dir, ".next", "BUILD_ID"), label);
		writeFileSync(join(dir, "node_modules", "mod.js"), label);
	}
	const read = (path: string) => readFileSync(path, "utf8");

	let live: string;
	let staging: string;
	let first: string;
	let second: string;
	beforeEach(() => {
		const origin = join(root, "origin");
		live = join(root, "live");
		staging = dashboardStagingDir();
		mkdirSync(origin);
		git(origin, "init", "-q", "-b", "main");
		writeFileSync(join(origin, ".gitignore"), ".next\nnode_modules\n");
		git(origin, "add", ".gitignore");
		first = commit(origin, "page.tsx", "one");
		git(root, "clone", "-q", origin, live);
		built(live, "old");
		second = commit(origin, "page.tsx", "two");
		mkdirSync(join(root, "home"), { recursive: true });
		git(root, "clone", "-q", origin, staging);
		git(staging, "checkout", "-q", "--detach", second);
		built(staging, "new");
		writeDeployState({ dashboard: { applied: { sha: first, appliedAt: "" } } });
	});

	test("applies: source and build output move to the release", async () => {
		expect(await applyDashboard(live, { sha: second, tag: "build-2" })).toBe(second);
		expect(git(live, "rev-parse", "HEAD")).toBe(second);
		expect(read(join(live, "page.tsx"))).toBe("two");
		expect(read(join(live, ".next/BUILD_ID"))).toBe("new");
		expect(read(join(live, "node_modules/mod.js"))).toBe("new");
		expect(readDeployState()?.dashboard).toMatchObject({ applied: { sha: second }, previous: { sha: first } });
		expect(readDeployHistory()[0]).toMatchObject({ part: "dashboard", kind: "applied", sha: second, from: first });
	});

	test("rolls back to the build kept from before", async () => {
		await applyDashboard(live, { sha: second });
		expect(await rollBackDashboard(live, second)).toBe(true);
		expect(git(live, "rev-parse", "HEAD")).toBe(first);
		expect(read(join(live, ".next/BUILD_ID"))).toBe("old");
		expect(readDeployState()?.dashboard).toMatchObject({ applied: { sha: first }, failed: { sha: second, step: "startup" } });
		expect(readDeployHistory()[0]).toMatchObject({ part: "dashboard", kind: "rolled-back" });
	});

	test("does not roll back a newer release that replaced the broken one", async () => {
		await applyDashboard(live, { sha: second });
		expect(await rollBackDashboard(live, first)).toBe(true);
		expect(git(live, "rev-parse", "HEAD")).toBe(second);
		expect(read(join(live, ".next/BUILD_ID"))).toBe("new");
		expect(readDeployState()?.dashboard?.failed).toBeUndefined();
	});

	test("refuses a staging clone holding another commit, touching nothing", async () => {
		git(staging, "checkout", "-q", "--detach", first);
		expect(await applyDashboard(live, { sha: second })).toBeNull();
		expect(read(join(live, ".next/BUILD_ID"))).toBe("old");
		expect(readDeployState()?.dashboard).toMatchObject({ failed: { sha: second, step: "apply" } });
	});

	test("leaves the bot's state alone", async () => {
		writeDeployState({ applied: { sha: sha("9"), appliedAt: "" }, dashboard: { applied: { sha: first, appliedAt: "" } } });
		await applyDashboard(live, { sha: second });
		expect(readDeployState()?.applied?.sha).toBe(sha("9"));
	});
});

describe("stopping the dashboard", () => {
	test("waits for a swap or rollback in progress", async () => {
		const runner = new DashboardRunner(root, (work) => work());
		let finish = () => {};
		(runner as unknown as { busy: Promise<unknown> }).busy = new Promise<void>((r) => {
			finish = r;
		});
		let stopped = false;
		const stopping = runner.stop().then(() => {
			stopped = true;
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(stopped).toBe(false);
		finish();
		await stopping;
		expect(stopped).toBe(true);
	});
});

describe("the dashboard's environment", () => {
	test("leaves out the bot's secrets and whatever its .env sets, keeping PORT", () => {
		writeFileSync(join(root, ".env"), "PORT=4000\nexport BOT_ONLY=1\n# NOT_THIS=1\n");
		const env = scrubbedEnv(root);
		for (const name of ["TOKEN", "OAUTH_TOKEN", "DATABASE_URL", "AMHRA_GITHUB_TOKEN", "BOT_ONLY"]) {
			expect(name in env).toBe(true);
			expect(env[name]).toBeUndefined();
		}
		expect("PORT" in env).toBe(false);
		expect("NOT_THIS" in env).toBe(false);
	});
});

describe("a dashboard build that fails", () => {
	test("is tried again after a network blip, up to three times for install and build", () => {
		expect(stageFailedForGood("fetch", 10)).toBe(false);
		expect(stageFailedForGood("build", 1)).toBe(false);
		expect(stageFailedForGood("install", 2)).toBe(false);
		expect(stageFailedForGood("build", 3)).toBe(true);
		expect(stageFailedForGood("verify", 1)).toBe(true);
	});
});
