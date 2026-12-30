import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { Account } from "@prisma/client";
import express from "express";
import type { CustomClient } from "../lib/custom";
import { Permission } from "../lib/db/permission";
import { logger, resetLog } from "../lib/log/logger";

// The routes reach the database module, which only wants a URL to exist; nothing connects.
const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const { mayWatch, nudgePlayer, registerStream } = await import("../lib/server/stream");
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

const GUILD = "123456789012345678";
const state = { volume: 1 };
let looks = 0;
const client = {
	player: new Map([[GUILD, { getData: () => (looks++, { ...state, queues: [] }) }]]),
	guilds: { cache: new Map([[GUILD, { name: "Test server", channels: { cache: new Map() }, members: { me: null }, voiceStates: { cache: new Map() } }]]) },
} as unknown as CustomClient;

let account: Account | null = null;
let allowed = true;
let server: Server;
let base = "";

beforeAll(async () => {
	const app = express();
	registerStream(app, client, { authenticate: async () => account, mayWatch: async () => allowed, hidesFrom: async () => () => false, discordIdOf: async () => null });
	server = await new Promise<Server>((resolve) => {
		const made = app.listen(0, () => resolve(made));
	});
	base = `http://localhost:${(server.address() as AddressInfo).port}/api/stream`;
});
afterAll(() => void server.close());
beforeEach(() => {
	account = { id: "a", type: "web", permission: Permission.Admin } as unknown as Account;
	allowed = true;
	state.volume = 1;
	resetLog();
});

/** Opens a stream and reads its messages one by one. */
async function open(topics: string) {
	const stop = new AbortController();
	const res = await fetch(`${base}?topics=${topics}`, { signal: stop.signal });
	const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
	let text = "";
	const next = async () => {
		while (!text.includes("\n\n")) {
			const { value, done } = await reader.read();
			if (done) throw new Error("the stream ended");
			text += value;
		}
		const at = text.indexOf("\n\n");
		const message = JSON.parse(text.slice("data: ".length, at));
		text = text.slice(at + 2);
		return message;
	};
	return { res, next, close: () => stop.abort() };
}

describe("GET /api/stream", () => {
	test("refuses what makes no sense, strangers, and those without the right", async () => {
		expect((await fetch(`${base}?topics=secrets`)).status).toBe(400);
		allowed = false;
		expect((await fetch(`${base}?topics=logs`)).status).toBe(403);
		account = null;
		expect((await fetch(`${base}?topics=logs`)).status).toBe(401);
	});

	test("sends the player at once, then each change", async () => {
		const page = await open(`player:${GUILD}`);
		expect(page.res.headers.get("content-type")).toStartWith("text/event-stream");
		expect(page.res.headers.get("cache-control")).toContain("no-transform");
		const first = await page.next();
		expect(first).toMatchObject({ topic: `player:${GUILD}`, data: { volume: 1, helpers: [], schedules: [] } });
		state.volume = 0.5;
		const asked = Date.now();
		nudgePlayer({ guildId: GUILD });
		expect((await page.next()).data.volume).toBe(0.5);
		expect(Date.now() - asked).toBeLessThan(400);
		page.close();
	});

	test("a page that joins starts from now, even when it changes straight back", async () => {
		const first = await open(`player:${GUILD}`);
		await first.next();
		state.volume = 0.2;
		const second = await open(`player:${GUILD}`);
		expect((await second.next()).data.volume).toBe(0.2);
		state.volume = 1;
		nudgePlayer({ guildId: GUILD });
		expect((await second.next()).data.volume).toBe(1);
		first.close();
		second.close();
	});

	test("stops looking at a player nobody watches", async () => {
		const page = await open(`player:${GUILD}`);
		await page.next();
		page.close();
		await Bun.sleep(200);
		const before = looks;
		await Bun.sleep(1200);
		expect(looks).toBe(before);
	});

	test("sends the log so far, then new lines, with the server's name", async () => {
		const quiet = spyOn(console, "log").mockImplementation(() => {});
		const log = logger("voice");
		log.info("Before");
		const page = await open("logs");
		expect((await page.next()).data.all.map((line: { message: string }) => line.message)).toEqual(["Before"]);
		log.warn("After", { guild: GUILD });
		log.warn("After", { guild: GUILD });
		const { topic, data } = await page.next();
		expect(topic).toBe("logs");
		expect(data.add).toHaveLength(1);
		expect(data.add[0]).toMatchObject({ message: "After", level: "warn", area: "voice", count: 2, guildName: "Test server", type: "errwn" });
		page.close();
		quiet.mockRestore();
	});

	test("logs: with lines only the newest, and where the older ones begin", async () => {
		const quiet = spyOn(console, "log").mockImplementation(() => {});
		const log = logger("bot");
		for (const text of ["one", "two", "three"]) log.info(text);
		const page = await open("logs&lines=2");
		const { data } = await page.next();
		expect(data.all.map((line: { message: string }) => line.message)).toEqual(["two", "three"]);
		expect(data.next).toBe(data.all[0].id);
		expect(data.counts).toEqual({ lines: 3, errors: 0, warnings: 0 });
		page.close();
		quiet.mockRestore();
	});
	test("holds one account to twenty pages", async () => {
		account = { id: "many", type: "web", permission: Permission.Admin } as unknown as Account;
		const open20 = await Promise.all(Array.from({ length: 20 }, () => open("logs")));
		expect((await fetch(`${base}?topics=logs`)).status).toBe(429);
		for (const page of open20) page.close();
	});
});

describe("mayWatch", () => {
	const web = (permission: number) => ({ id: "a", type: "web", permission }) as unknown as Account;
	const visitor = { id: "v", type: "anonymous", permission: Permission.User, guildScope: [GUILD] } as unknown as Account;
	const player = { kind: "player", guildId: GUILD } as const;

	test("a visitor sees their own server's player, and nothing of the bot's", async () => {
		expect(await mayWatch(client, visitor, [player])).toBe(true);
		expect(await mayWatch(client, visitor, [{ kind: "player", guildId: "999999999999999999" }])).toBe(false);
		expect(await mayWatch(client, visitor, [player, { kind: "logs" }])).toBe(false);
		expect(await mayWatch(client, visitor, [{ kind: "status" }])).toBe(false);
	});
	test("the log takes the Logs flag; the status any admin flag", async () => {
		const some = web(Permission.User | Permission.Servers);
		expect(await mayWatch(client, some, [{ kind: "status" }])).toBe(true);
		expect(await mayWatch(client, some, [{ kind: "logs" }])).toBe(false);
		expect(await mayWatch(client, web(Permission.User | Permission.Logs), [{ kind: "logs" }])).toBe(true);
		expect(await mayWatch(client, web(Permission.User), [{ kind: "status" }])).toBe(false);
	});
});
