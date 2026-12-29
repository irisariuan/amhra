import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	HISTORY_KEEP,
	historyPath,
	readDeployHistory,
	recordDeployEvent,
} from "../lib/deployHistory";
import { readDeployState, requestCheck } from "../lib/deploy";
import {
	CHECK_STUCK_MS,
	botDeploy,
	buildNumber,
	dashboardDeploy,
	latestBuild,
	releasesBehind,
	toReleases,
	toRuns,
} from "../lib/pipelineSummary";

/**
 * The CI/CD page's data: the deploy history file, and turning GitHub's
 * answers and the state file into the rows the dashboard shows.
 */

const sha = (c: string) => c.repeat(40);

let root: string;
const saved = { ...process.env };
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "amhra-pipeline-"));
	process.env.AMHRA_DEPLOY_STATE = join(root, "home", "state.json");
	delete process.env.AMHRA_DEPLOY_HISTORY;
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	process.env = { ...saved };
});

describe("deploy history", () => {
	test("lives beside the state file and reads newest first", () => {
		expect(historyPath()).toBe(join(root, "home", "history.jsonl"));
		recordDeployEvent({ kind: "staged", sha: sha("a") });
		recordDeployEvent({ kind: "applied", sha: sha("a"), from: sha("b") });
		const events = readDeployHistory();
		expect(events.map((e) => e.kind)).toEqual(["applied", "staged"]);
		expect(events[0].from).toBe(sha("b"));
		expect(typeof events[0].at).toBe("string");
	});

	test("is empty when nothing was written", () => {
		expect(readDeployHistory()).toEqual([]);
	});

	test("skips lines it cannot read", () => {
		recordDeployEvent({ kind: "staged", sha: sha("a") });
		const path = historyPath();
		writeFileSync(path, `${readFileSync(path, "utf8")}{half a line\n"no"\n`);
		recordDeployEvent({ kind: "restarted" });
		expect(readDeployHistory().map((e) => e.kind)).toEqual(["restarted", "staged"]);
	});

	test("keeps only the newest events once it grows", () => {
		const detail = "x".repeat(800);
		for (let i = 0; i < 400; i++) recordDeployEvent({ kind: "restarted", detail: `${i} ${detail}` });
		const all = readDeployHistory(10_000);
		expect(all.length).toBeLessThanOrEqual(400);
		expect(all.length).toBeGreaterThanOrEqual(HISTORY_KEEP);
		expect(all[0].detail?.startsWith("399 ")).toBe(true);
	});

	test("limits what it returns", () => {
		for (let i = 0; i < 5; i++) recordDeployEvent({ kind: "restarted" });
		expect(readDeployHistory(3)).toHaveLength(3);
	});
});

describe("asking for a release check", () => {
	test("leaves the rest of the state alone", () => {
		requestCheck();
		const state = readDeployState();
		expect(typeof state?.checkRequested).toBe("string");
		expect(state?.applied).toBeUndefined();
	});
});

describe("GitHub answers", () => {
	test("runs keep what the page shows and skip junk", () => {
		const runs = toRuns({
			workflow_runs: [
				{
					id: 7,
					name: "CI",
					display_title: "Fix the thing",
					head_branch: "main",
					head_sha: sha("a"),
					event: "push",
					status: "completed",
					conclusion: "success",
					run_number: 42,
					html_url: "https://github.com/o/r/actions/runs/7",
					run_started_at: "2026-12-12T10:00:00Z",
					updated_at: "2026-12-12T10:05:00Z",
				},
				{ id: "nope" },
				null,
			],
		});
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({ workflow: "CI", conclusion: "success", runNumber: 42, branch: "main" });
		expect(toRuns({ message: "Not Found" })).toEqual([]);
	});

	test("releases come newest build first, without drafts", () => {
		const releases = toReleases([
			{ tag_name: "build-9", target_commitish: sha("a"), name: "build-9 (aaaaaaa)", published_at: "x" },
			{ tag_name: "build-11", target_commitish: sha("c") },
			{ tag_name: "build-12", target_commitish: sha("d"), draft: true },
			{ tag_name: "v1.0", target_commitish: "main" },
			{ tag_name: "build-10", target_commitish: sha("b") },
		]);
		expect(releases.map((r) => r.tag)).toEqual(["build-11", "build-10", "build-9", "v1.0"]);
		expect(releases[3].sha).toBeNull();
		expect(latestBuild(releases)?.tag).toBe("build-11");
		expect(toReleases({ message: "Not Found" })).toEqual([]);
	});

	test("build numbers", () => {
		expect(buildNumber("build-42")).toBe(42);
		expect(buildNumber("v1")).toBe(-1);
		expect(latestBuild([])).toBeNull();
	});

	test("how far behind the newest build", () => {
		const releases = toReleases([
			{ tag_name: "build-3", target_commitish: sha("c") },
			{ tag_name: "build-2", target_commitish: sha("b") },
			{ tag_name: "build-1", target_commitish: sha("a") },
		]);
		expect(releasesBehind(sha("c"), releases)).toBe(0);
		expect(releasesBehind(sha("a"), releases)).toBe(2);
		expect(releasesBehind(sha("f"), releases)).toBeNull();
		expect(releasesBehind(null, releases)).toBeNull();
	});
});

describe("the bot's deploy", () => {
	const base = { releases: [], history: [], supervised: true, autoUpgrade: true };

	test("with no state file", () => {
		const d = botDeploy({ ...base, now: 0, state: null, runningSha: null });
		expect(d.pending).toBeNull();
		expect(d.checkRequested).toBeNull();
		expect(d.behind).toBeNull();
	});

	test("a check nobody picked up is called stuck", () => {
		const at = "2026-12-12T10:00:00.000Z";
		const t = Date.parse(at);
		const state = { checkRequested: at };
		expect(botDeploy({ ...base, now: t + 1000, state, runningSha: null }).checkRequested?.stuck).toBe(false);
		expect(botDeploy({ ...base, now: t + CHECK_STUCK_MS + 1, state, runningSha: null }).checkRequested?.stuck).toBe(true);
	});

	describe("a failed release", () => {
		const failed = { sha: sha("b"), failedAt: "2026-12-22T10:00:00.000Z", step: "apply" };
		const shown = (appliedAt?: string) => {
			const part = { failed, ...(appliedAt ? { applied: { sha: sha("c"), appliedAt } } : {}) };
			return [
				botDeploy({ ...base, now: 0, state: part, runningSha: null }).failed,
				dashboardDeploy({ state: { dashboard: part }, managed: true, releases: [] }).failed,
			];
		};

		test("shows while nothing was applied after it", () => {
			expect(shown()).toEqual([failed, failed]);
			expect(shown("2026-12-21T10:00:00.000Z")).toEqual([failed, failed]);
			// A rollback can write both in the same millisecond.
			expect(shown(failed.failedAt)).toEqual([failed, failed]);
		});

		test("goes once a later release is applied", () => {
			expect(shown("2026-12-23T10:00:00.000Z")).toEqual([null, null]);
		});
	});

	test("carries what runs and what waits", () => {
		const d = botDeploy({
			...base,
			now: 0,
			runningSha: sha("a"),
			state: {
				applied: { sha: sha("a"), appliedAt: "t" },
				previous: { sha: sha("9") },
				pending: { sha: sha("b"), subject: "s", builtAt: "t", tag: "build-2" },
				lastCheck: { at: "t", outcome: "built", sha: sha("b") },
			},
		});
		expect(d.running).toMatchObject({ sha: sha("a"), previous: sha("9") });
		expect(d.pending?.tag).toBe("build-2");
		expect(d.lastCheck?.outcome).toBe("built");
	});
});
