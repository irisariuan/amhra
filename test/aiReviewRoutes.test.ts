import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Express, Request, Response } from "express";
import type { CustomClient } from "../lib/custom";
import { Permission } from "../lib/db/permission";
import { aiReviewLevel, replaceAiReviewLevel, useAiReviewFile } from "../lib/aiReview";
import { GLOBAL_SERVER_ID } from "../lib/guildSetting";

// The routes reach the database module, which only wants a URL to exist; nothing connects.
const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const { registerAiReviewRoutes } = await import("../lib/server/aiReviewRoutes");
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

type Handler = (req: Request, res: Response) => Promise<unknown>;
const handlers = new Map<string, Handler>();
const take = (method: string) => (path: string, ...rest: Handler[]) => {
	handlers.set(`${method} ${path}`, rest.at(-1) as Handler);
};
registerAiReviewRoutes(
	{ get: take("GET"), post: take("POST"), delete: take("DELETE") } as unknown as Express,
	{ player: new Map() } as unknown as CustomClient,
);

const OVERRIDES = "/api/servers/:id/ai-review/overrides";
const VIDEO = "abcdefghijk";

/** Call a route's own handler, past the sign-in check, as an account with these flags. */
async function call(route: string, params: Record<string, string>, body: unknown, permission: number) {
	const answer: { status: number; body?: Record<string, unknown> } = { status: 200 };
	const account = { id: "account-1234", type: "web", permission, displayName: "Ada" };
	const res = {
		locals: { account },
		status(code: number) {
			answer.status = code;
			return res;
		},
		sendStatus(code: number) {
			answer.status = code;
			return res;
		},
		json(value: Record<string, unknown>) {
			answer.body = value;
			return res;
		},
	};
	await handlers.get(route)?.({ params, body } as unknown as Request, res as unknown as Response);
	return answer;
}

describe("overriding AI review for every server", () => {
	const dir = mkdtempSync(join(tmpdir(), "aireview-routes-"));
	const flag = Permission.User | Permission.AiReview;
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	beforeEach(() => {
		useAiReviewFile(join(dir, "aiReview.json"));
		// Its title is known already, so nothing is looked up
		replaceAiReviewLevel(GLOBAL_SERVER_ID, {
			allowed: true,
			rules: ["no x"],
			overrides: [{ videoId: VIDEO, title: "Some Song", allow: true, by: "Bob", at: 1 }],
		});
	});

	test("takes a link, changes the song in place, and leaves the rules alone", async () => {
		const done = await call(`POST ${OVERRIDES}`, { id: "global" }, { video: `https://youtu.be/${VIDEO}`, allow: false }, flag);
		expect(done.status).toBe(200);
		expect(done.body?.overrides).toMatchObject([{ videoId: VIDEO, title: "Some Song", allow: false, by: "Ada" }]);
		expect(aiReviewLevel(GLOBAL_SERVER_ID).rules).toEqual(["no x"]);
	});

	test("needs the AiReview flag", async () => {
		const other = Permission.User | Permission.Servers;
		expect((await call(`POST ${OVERRIDES}`, { id: "global" }, { video: VIDEO, allow: false }, other)).status).toBe(403);
		expect((await call(`DELETE ${OVERRIDES}/:videoId`, { id: "global", videoId: VIDEO }, undefined, other)).status).toBe(403);
		expect(aiReviewLevel(GLOBAL_SERVER_ID).overrides?.[0].allow).toBe(true);
	});

	test("refuses what is no song", async () => {
		const bad = await call(`POST ${OVERRIDES}`, { id: "global" }, { video: "never gonna", allow: true }, flag);
		expect([bad.status, bad.body?.error]).toEqual([400, "bad-video"]);
		expect((await call(`POST ${OVERRIDES}`, { id: "global" }, { video: VIDEO }, flag)).status).toBe(400);
	});

	test("removes one; removing it again is a 404", async () => {
		const at = { id: "global", videoId: VIDEO };
		expect((await call(`DELETE ${OVERRIDES}/:videoId`, at, undefined, flag)).body?.overrides).toEqual([]);
		expect((await call(`DELETE ${OVERRIDES}/:videoId`, at, undefined, flag)).status).toBe(404);
	});

	test("a server sees what is set for all, but not by whom", async () => {
		const seen = await call("GET /api/servers/:id/ai-review", { id: "123456789012345678" }, undefined, flag | Permission.Admin);
		expect(seen.status).toBe(200);
		expect(seen.body?.globalOverrides).toEqual([{ videoId: VIDEO, title: "Some Song", allow: true, at: 1 }]);
		expect(seen.body?.overrides).toEqual([]);
	});
});
