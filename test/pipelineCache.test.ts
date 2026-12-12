import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectPipeline } from "../lib/pipeline";

/**
 * Without a token GitHub allows 60 asks an hour per address, so the CI/CD
 * page must not ask again on every refresh: answers and failures are kept,
 * and callers asking at the same time share one fetch.
 */

const realFetch = globalThis.fetch;
const saved = { ...process.env };
let calls: string[] = [];
let answer: () => Response;

beforeEach(() => {
	calls = [];
	answer = () => new Response("[]", { status: 200 });
	globalThis.fetch = (async (url: string | URL | Request) => {
		calls.push(String(url));
		await Bun.sleep(5);
		return answer();
	}) as typeof fetch;
	delete process.env.AMHRA_GITHUB_TOKEN;
	process.env.AMHRA_DEPLOY_STATE = join(mkdtempSync(join(tmpdir(), "amhra-pc-")), "state.json");
});
afterAll(() => {
	globalThis.fetch = realFetch;
	process.env = { ...saved };
});

// The cache lives for the whole module, so each test uses its own repos.
const repos = (name: string) => {
	process.env.AMHRA_REPO = `test/${name}-bot`;
	process.env.AMHRA_DASHBOARD_REPO = `test/${name}-dash`;
};

test("answers are kept, and a forced read soon after does not ask again", async () => {
	repos("kept");
	await collectPipeline();
	expect(calls.length).toBe(4);
	await collectPipeline();
	await collectPipeline(true);
	expect(calls.length).toBe(4);
});

test("pages loading at the same time share one ask per path", async () => {
	repos("shared");
	await Promise.all([collectPipeline(), collectPipeline()]);
	expect(calls.length).toBe(4);
});

test("failures are kept too", async () => {
	repos("missing");
	answer = () => new Response("{}", { status: 404 });
	const first = await collectPipeline();
	expect(first.repos[0].error).toContain("cannot find");
	expect(calls.length).toBe(4);
	const again = await collectPipeline(true);
	expect(again.repos[0].error).toContain("cannot find");
	expect(calls.length).toBe(4);
});
