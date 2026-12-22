import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateDeployState } from "../lib/deploy";
import { recordDeployEvent } from "../lib/deployHistory";
import { buildTags, deployBuilds, runningSha, versionLabel } from "../lib/version";

/** One way to write a version: `build-N (commit)`. */

const sha = (c: string) => c.repeat(40);

let root: string;
const saved = { ...process.env };
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "amhra-version-"));
	process.env.AMHRA_DEPLOY_STATE = join(root, "state.json");
	delete process.env.AMHRA_DEPLOY_HISTORY;
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	process.env = { ...saved };
});

describe("versions", () => {
	test("show the release and the commit", () => {
		recordDeployEvent({ kind: "staged", sha: sha("a"), tag: "build-7" });
		expect(versionLabel(sha("a"))).toBe("build-7 (aaaaaaa)");
	});

	test("take a tag that is already known", () => {
		expect(versionLabel(sha("a"), "build-9")).toBe("build-9 (aaaaaaa)");
	});

	test("show the commit alone when it was never released, and say when unknown", () => {
		expect(versionLabel(sha("a"))).toBe("aaaaaaa");
		expect(versionLabel(null)).toBe("an unknown version");
	});

	test("run from the last apply", () => {
		updateDeployState((s) => ({ ...s, applied: { sha: sha("b"), appliedAt: "2026-01-01T00:00:00Z" } }));
		expect(runningSha()).toBe(sha("b"));
	});

	test("know a release still being built, and one far back in the history", () => {
		recordDeployEvent({ kind: "applied", sha: sha("a"), tag: "build-1" });
		for (let i = 0; i < 80; i++) recordDeployEvent({ kind: "restarted", sha: sha("a") });
		updateDeployState((s) => ({ ...s, staging: { sha: sha("c"), tag: "build-3", startedAt: "2026-01-01T00:00:00Z" } }));
		expect(buildTags([sha("a"), sha("c"), sha("d"), null])).toEqual({ [sha("a")]: "build-1", [sha("c")]: "build-3" });
	});

	test("list only the releases the deploy state and the caller name", () => {
		recordDeployEvent({ kind: "applied", sha: sha("a"), tag: "build-1" });
		recordDeployEvent({ kind: "applied", sha: sha("b"), tag: "build-2" });
		recordDeployEvent({ kind: "applied", sha: sha("c"), tag: "build-3" });
		updateDeployState((s) => ({
			...s,
			applied: { sha: sha("b"), appliedAt: "2026-01-01T00:00:00Z" },
			previous: { sha: sha("a") },
		}));
		expect(deployBuilds({ applied: { sha: sha("b"), appliedAt: "" }, previous: { sha: sha("a") } })).toEqual({
			[sha("a")]: "build-1",
			[sha("b")]: "build-2",
		});
		expect(deployBuilds(null, [sha("c")])[sha("c")]).toBe("build-3");
	});
});
