import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Express, Request, Response } from "express";
import type { CustomClient } from "../lib/custom";
import { Permission } from "../lib/db/permission";
import { aiReviewLevel, replaceAiReviewLevel, useAiReviewFile } from "../lib/aiReview";
import { GLOBAL_SERVER_ID } from "../lib/guildSetting";
import { modLog, useModLogDir } from "../lib/modLog";
import * as youtube from "../lib/youtube";

// The routes reach the database module, which only wants a URL to exist; nothing connects.
const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const { registerAiReviewRoutes } = await import("../lib/server/aiReviewRoutes");
const { prisma } = await import("../lib/db/core");
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

const GUILD = "123456789012345678";
const OTHER_GUILD = "223456789012345678";
/** The account's Discord member in each server: an administrator in one, nobody much in the other. */
const memberOf = (admin: boolean, roles: string[] = []) => ({
	permissions: { has: () => admin },
	roles: { cache: new Map(roles.map((id) => [id, { id }])) },
});
const guildWith = (id: string, member: ReturnType<typeof memberOf>) => ({
	id,
	roles: { cache: new Map() },
	members: { cache: new Map([["discord-1", { ...member, guild: { id } }]]) },
});
const guilds = new Map([
	[GUILD, guildWith(GUILD, memberOf(true))],
	[OTHER_GUILD, guildWith(OTHER_GUILD, memberOf(false))],
]);

type Handler = (req: Request, res: Response) => Promise<unknown>;
const handlers = new Map<string, Handler>();
const take = (method: string) => (path: string, ...rest: Handler[]) => {
	handlers.set(`${method} ${path}`, rest.at(-1) as Handler);
};
registerAiReviewRoutes(
	{ get: take("GET"), post: take("POST"), delete: take("DELETE") } as unknown as Express,
	{ player: new Map(), guilds: { cache: guilds } } as unknown as CustomClient,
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
		const seen = await call("GET /api/servers/:id/ai-review", { id: GUILD }, undefined, flag | Permission.Admin);
		expect(seen.status).toBe(200);
		expect(seen.body?.globalOverrides).toEqual([{ videoId: VIDEO, title: "Some Song", allow: true, at: 1 }]);
		expect(seen.body?.overrides).toEqual([]);
	});
});

describe("overriding AI review as a server's admin", () => {
	const dir = mkdtempSync(join(tmpdir(), "aireview-routes-server-"));
	const identities = prisma.discordIdentity;
	const plain = Permission.User;
	beforeAll(() => {
		// The account is linked to the member above; the database is never asked
		Object.defineProperty(prisma, "discordIdentity", {
			configurable: true,
			value: { findUnique: async () => ({ discordId: "discord-1" }) },
		});
	});
	afterAll(() => {
		Object.defineProperty(prisma, "discordIdentity", { configurable: true, value: identities });
		rmSync(dir, { recursive: true, force: true });
	});
	beforeEach(() => {
		useAiReviewFile(join(dir, "aiReview.json"));
		const own = { enabled: true, overrides: [{ videoId: VIDEO, title: "Some Song", allow: true, by: "Bob", at: 1 }] };
		replaceAiReviewLevel(GLOBAL_SERVER_ID, { allowed: true, overrides: own.overrides });
		replaceAiReviewLevel(GUILD, own);
		replaceAiReviewLevel(OTHER_GUILD, own);
	});
	const block = (id: string) => call(`POST ${OVERRIDES}`, { id }, { video: VIDEO, allow: false }, plain);
	const stored = (level: string) => aiReviewLevel(level).overrides?.[0].allow;

	test("may on their own server", async () => {
		expect((await block(GUILD)).status).toBe(200);
		expect(stored(GUILD)).toBe(false);
	});
	test("not on another server, nor for every server", async () => {
		expect((await block(OTHER_GUILD)).status).toBe(403);
		expect((await block("global")).status).toBe(403);
		for (const id of [OTHER_GUILD, "global"]) {
			expect((await call(`DELETE ${OVERRIDES}/:videoId`, { id, videoId: VIDEO }, undefined, plain)).status).toBe(403);
		}
		expect([stored(OTHER_GUILD), stored(GLOBAL_SERVER_ID)]).toEqual([true, true]);
	});
	test("may set how many queued songs are checked ahead, on their own server only", async () => {
		const set = (id: string, ahead: unknown) => call("POST /api/servers/:id/ai-review", { id }, { ahead }, plain);
		expect((await call("GET /api/servers/:id/ai-review", { id: GUILD }, undefined, plain)).body).toMatchObject({
			ahead: null,
			defaultAhead: 1,
			maxAhead: 20,
		});
		expect((await set(GUILD, 5)).body?.ahead).toBe(5);
		for (const bad of [-1, 21, 2.5, "4", null]) expect((await set(GUILD, bad)).status).toBe(400);
		expect(aiReviewLevel(GUILD).ahead).toBe(5);
		expect((await set(OTHER_GUILD, 5)).status).toBe(403);
		expect(aiReviewLevel(OTHER_GUILD).ahead).toBeUndefined();
	});
	test("not while a web admin has not allowed review there", async () => {
		replaceAiReviewLevel(GLOBAL_SERVER_ID, {});
		expect((await block(GUILD)).status).toBe(403);
	});
	test("a flip needs no title, but a bare word that is no video is refused", async () => {
		replaceAiReviewLevel(GUILD, { enabled: true, overrides: [{ videoId: VIDEO, allow: true, by: "Bob", at: 1 }] });
		// Looking a video up finds nothing here. Not by a stand-in for fetch: the
		// lookup does not use it, and would wait for the real YouTube.
		const lookup = spyOn(youtube, "getYouTubeVideoInfo").mockRejectedValue(new Error("no such video"));
		try {
			expect((await block(GUILD)).status).toBe(200);
			const word = await call(`POST ${OVERRIDES}`, { id: GUILD }, { video: "nevergonnag", allow: false }, plain);
			expect([word.status, word.body?.error]).toEqual([400, "bad-video"]);
			expect(lookup).toHaveBeenCalled();
		} finally {
			lookup.mockRestore();
		}
	});
	test("the AI's recent answers go only to those who may open the moderation log", async () => {
		const logs = mkdtempSync(join(tmpdir(), "aireview-modlog-"));
		useModLogDir(logs);
		modLog(GUILD, "ai_refused", { title: "Refused", url: "https://youtu.be/bbbbbbbbbbb" });
		const see = async (permission: number) =>
			(await call("GET /api/servers/:id/ai-review", { id: GUILD }, undefined, permission)).body?.recent;
		expect(await see(plain)).toMatchObject([{ videoId: "bbbbbbbbbbb", allow: false }]);
		// The AiReview flag alone, with no hold on the server itself
		guilds.set(GUILD, guildWith(GUILD, memberOf(false)));
		expect(await see(plain | Permission.AiReview)).toEqual([]);
		guilds.set(GUILD, guildWith(GUILD, memberOf(true)));
		useModLogDir(join(logs, "after"));
		rmSync(logs, { recursive: true, force: true });
	});
});
