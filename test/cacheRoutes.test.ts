import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import type { CustomAudioPlayer, CustomClient } from "../lib/custom";
import * as cache from "../lib/voice/cache";
import { cachedSongs, planCacheClear, TEMP_GRACE_MS } from "../lib/voice/cachePlan";

/** The song cache from the dashboard: what is listed, and what deleting may and may not touch. */

// Taken now: further down they are replaced for the routes
const { clearCache, listSongs } = { ...cache };

const now = 10_000_000_000;
const file = (name: string, size = 10, ageMs = 0) => ({ name, size, mtimeMs: now - ageMs });

describe("what is in the cache", () => {
	test("a song counts its index, and the last used comes first", () => {
		const songs = cachedSongs([file("old.music", 100, 5000), file("old.idx", 7), file("new.music", 50), file("lone.idx"), file("x.temp.music"), file(".gitkeep")]);
		expect(songs).toEqual([
			{ id: "new", bytes: 50, usedAt: now },
			{ id: "old", bytes: 107, usedAt: now - 5000 },
		]);
	});

	test("clearing takes songs and old leftovers, and nothing else", () => {
		const files = [
			file("a.music"), file("a.idx"), file("kept.music"), file("kept.idx"),
			file("fresh.temp.music"), file("stale.temp.music", 10, TEMP_GRACE_MS),
			file("guests"), file("browser"), file(".gitkeep"),
		];
		expect(planCacheClear(files, ["kept"], now)).toEqual(["a.music", "a.idx", "stale.temp.music"]);
	});

	test("clearing on disk leaves the folders beside the songs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "cache-clear-"));
		mkdirSync(join(dir, "guests"));
		writeFileSync(join(dir, "guests", "cookies.txt"), "x");
		for (const name of ["a.music", "a.idx", "b.music"]) writeFileSync(join(dir, name), "12345");
		expect(await clearCache(() => ["b"], dir)).toEqual({ songs: 1, freedBytes: 10, failed: 0 });
		expect(readdirSync(dir).sort()).toEqual(["b.music", "guests"]);
		expect(existsSync(join(dir, "guests", "cookies.txt"))).toBe(true);
		expect((await listSongs(dir)).map((song) => song.id)).toEqual(["b"]);
		rmSync(dir, { recursive: true });
	});

	test("a song that starts while the folder is listed is kept", async () => {
		const dir = mkdtempSync(join(tmpdir(), "cache-clear-"));
		for (const name of ["a.music", "b.music"]) writeFileSync(join(dir, name), "12345");
		const playing: string[] = [];
		const cleared = clearCache(() => playing, dir);
		playing.push("b");
		expect((await cleared).songs).toBe(1);
		expect(readdirSync(dir)).toEqual(["b.music"]);
		rmSync(dir, { recursive: true });
	});
});

const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const authModule = await import("../lib/server/auth");
const stream = await import("../lib/voice/stream");
const history = await import("../lib/voice/listenHistory");
const { registerCacheRoutes, songsInUse } = await import("../lib/server/cacheRoutes");
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

const [PLAYING, NEXT, IDLE, BUSY] = ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc", "ddddddddddd"];
const link = (id: string) => ({ url: `https://www.youtube.com/watch?v=${id}` });
const client = {
	player: new Map([["g", { isPlaying: true, nowPlaying: link(PLAYING), loading: null, upNext: link(NEXT), nativePlayback: { armed: null } } as unknown as CustomAudioPlayer]]),
} as unknown as CustomClient;

let songs: string[] = [];
let dropped: string[] = [];
let clearedKeeping: string[] = [];
let outcome: () => Promise<"done" | "off" | "too-large"> = async () => "done";
let allowed = true;
const spies = [
	spyOn(authModule, "auth").mockImplementation((() => (_req: unknown, res: { sendStatus: (n: number) => void }, next: () => void) =>
		allowed ? next() : res.sendStatus(403)) as never),
	spyOn(authModule, "getRequestAccount").mockImplementation(() => ({ id: "me" }) as never),
	spyOn(cache, "listSongs").mockImplementation(async () => songs.map((id) => ({ id, bytes: 5, usedAt: 1 }))),
	spyOn(cache, "isCached").mockImplementation((id) => songs.includes(id)),
	spyOn(cache, "dropCached").mockImplementation(async (id) => {
		dropped.push(id);
		songs = songs.filter((song) => song !== id);
	}),
	spyOn(cache, "clearCache").mockImplementation(async (keep) => {
		clearedKeeping = [...keep()];
		songs = songs.filter((song) => clearedKeeping.includes(song));
		return { songs: 1, freedBytes: 5, failed: 0 };
	}),
	spyOn(stream, "activeIds").mockImplementation(() => [BUSY]),
	spyOn(stream, "refetch").mockImplementation(() => outcome()),
	spyOn(history, "titlesPlayed").mockImplementation(() => new Map([[IDLE, "A Song"]])),
];

const app = express();
registerCacheRoutes(app, client);
const server: Server = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => (server.listening ? resolve() : server.once("listening", resolve)));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/cache`;
const ask = (path = "", method = "GET") => fetch(`${base}${path}`, { method });

afterAll(() => {
	for (const spy of spies) spy.mockRestore();
	server.close();
});
beforeEach(() => {
	songs = [PLAYING, NEXT, IDLE, BUSY];
	dropped = [];
	allowed = true;
	outcome = async () => "done";
});

describe("the routes", () => {
	test("what plays and what is up next is in use", () => {
		expect(songsInUse(client)).toEqual(new Set([PLAYING, NEXT]));
	});

	test("lists each song with its title and state", async () => {
		const reply = await (await ask()).json();
		expect(reply.bytes).toBe(20);
		expect(reply.songs.map((s: { state: string }) => s.state)).toEqual(["in-use", "in-use", "idle", "downloading"]);
		expect(reply.songs[2].title).toBe("A Song");
		expect(reply.songs[0].title).toBeNull();
	});

	test("deletes an idle song only", async () => {
		expect((await ask(`/${IDLE}`, "DELETE")).status).toBe(200);
		expect(dropped).toEqual([IDLE]);
		for (const [id, error] of [[PLAYING, "in-use"], [NEXT, "in-use"], [BUSY, "downloading"]]) {
			const res = await ask(`/${id}`, "DELETE");
			expect(res.status).toBe(409);
			expect(await res.json()).toEqual({ error });
		}
		expect(dropped).toEqual([IDLE]);
	});

	test("an id that is no cached song goes nowhere", async () => {
		expect((await ask("/..%2F..%2Fdata%2Fsetting", "DELETE")).status).toBe(404);
		expect((await ask("/eeeeeeeeeee/refetch", "POST")).status).toBe(404);
		expect(dropped).toEqual([]);
	});

	test("clearing keeps what is in use or downloading", async () => {
		const reply = await (await ask("", "DELETE")).json();
		expect(clearedKeeping.sort()).toEqual([PLAYING, NEXT, BUSY].sort());
		expect(reply).toEqual({ songs: 1, freedBytes: 5, failed: 0, kept: 3 });
	});

	test("downloading again tells how it went", async () => {
		const again = () => ask(`/${IDLE}/refetch`, "POST");
		expect((await again()).status).toBe(200);
		outcome = async () => "too-large";
		expect(await (await again()).json()).toEqual({ error: "too-large" });
		outcome = async () => {
			throw new Error("refused");
		};
		expect((await again()).status).toBe(502);
		expect((await ask(`/${PLAYING}/refetch`, "POST")).status).toBe(409);
	});

	test("nobody else gets in", async () => {
		allowed = false;
		for (const [path, method] of [["", "GET"], ["", "DELETE"], [`/${IDLE}`, "DELETE"], [`/${IDLE}/refetch`, "POST"]]) {
			expect((await ask(path, method)).status).toBe(403);
		}
		expect(dropped).toEqual([]);
	});
});
