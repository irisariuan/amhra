import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogEntry } from "../lib/log/entry";
import { logger, resetLog, useLogDir } from "../lib/log/logger";
import { logCounts, searchLog } from "../lib/log/search";
import { LogQuerySchema, parseLines } from "../lib/server/logQuery";

const now = Date.parse("2026-12-22T09:00:00Z");
const DAY = 24 * 60 * 60_000;
const GUILD = "123456789012345678";
let dir = "";
let quiet: { mockRestore(): void }[] = [];

/** Lines of one day, `ago` days before, as that day's file has them */
function day(ago: number, messages: string[], more: Partial<LogEntry> = {}) {
	const first = now - ago * DAY;
	const lines = messages.map((message, i) => ({ id: (first + i) * 1000, time: first + i, level: "info", area: "player", message, ...more }));
	writeFileSync(join(dir, `${new Date(first).toISOString().slice(0, 10)}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}
const said = async (...args: Parameters<typeof searchLog>) => (await searchLog(...args)).entries.map((entry) => entry.message);

beforeEach(() => {
	resetLog();
	setSystemTime(now);
	dir = mkdtempSync(join(tmpdir(), "amhra-log-"));
	useLogDir(dir);
	quiet = [spyOn(console, "log").mockImplementation(() => {}), spyOn(console, "error").mockImplementation(() => {})];
});
afterEach(() => {
	for (const spy of quiet) spy.mockRestore();
	setSystemTime();
	useLogDir(null);
	resetLog();
	rmSync(dir, { recursive: true, force: true });
});

describe("searchLog", () => {
	test("goes on from memory into the files, newest first, with no line twice", async () => {
		day(2, ["a", "b"]);
		day(1, ["c", "d"]);
		const log = logger("player");
		log.info("e");
		log.info("f");
		const seen: string[] = [];
		let before: number | undefined;
		for (let i = 0; i < 10; i++) {
			const { entries, next } = await searchLog({ limit: 2, before });
			seen.push(...entries.map((entry) => entry.message));
			if (next === null) break;
			before = next;
		}
		expect(seen).toEqual(["f", "e", "d", "c", "b", "a"]);
	});
	test("finds words in the line, its detail, and the names of its area and server", async () => {
		day(3, ["Playing Neon Rain"], { guildId: GUILD, detail: "from the radio" });
		day(1, ["Queue saved"], { area: "data" });
		const guildName = (id: string) => (id === GUILD ? "Tea Room" : undefined);
		const areaNames = new Map([["player", "プレイヤー"]]);
		const find = (q: string) => said({ limit: 5, words: q.toLowerCase().split(" "), guildName, areaNames });
		expect(await find("neon")).toEqual(["Playing Neon Rain"]);
		expect(await find("RADIO tea")).toEqual(["Playing Neon Rain"]);
		expect(await find("プレイヤー")).toEqual(["Playing Neon Rain"]);
		expect(await find("neon queue")).toEqual([]);
	});
	test("keeps to a level, an area and a server", async () => {
		day(2, ["one"], { level: "error", guildId: GUILD });
		day(1, ["two"], { area: "voice" });
		expect(await said({ limit: 5, level: "error" })).toEqual(["one"]);
		expect(await said({ limit: 5, area: "voice" })).toEqual(["two"]);
		expect(await said({ limit: 5, guildId: GUILD })).toEqual(["one"]);
	});
	test("leaves out what is past its 30 days, also in a file not deleted yet", async () => {
		day(31, ["gone"]);
		day(29, ["here"]);
		expect(await said({ limit: 5 })).toEqual(["here"]);
	});
	test("stops when it takes long, and goes on from there", async () => {
		for (const ago of [1, 2, 3]) day(ago, [`day ${ago}`]);
		// So little time that each part is a single day
		const parts: string[][] = [];
		for (let before: number | undefined; parts.length < 10; ) {
			const { entries, next } = await searchLog({ limit: 5, words: ["3"], before }, { maxMs: -1 });
			parts.push(entries.map((entry) => entry.message));
			if (next === null) break;
			before = next;
		}
		expect(parts).toEqual([[], [], ["day 3"]]);
	});
	test("leaves room for other work while many search at once", async () => {
		for (const ago of [1, 2, 3, 4]) day(ago, Array.from({ length: 3000 }, (_, i) => `line ${i}`));
		let turns = 0;
		let going = true;
		const count = () => {
			turns++;
			if (going) setImmediate(count);
		};
		setImmediate(count);
		const all = await Promise.all(Array.from({ length: 5 }, () => searchLog({ limit: 5, words: ["nowhere"] })));
		going = false;
		expect(all.every((part) => part.entries.length === 0 && part.next === null)).toBe(true);
		// Once for each thousand lines of each search, at the least
		expect(turns).toBeGreaterThanOrEqual(5 * 4 * 3);
	});
	test("stops for a page that is gone", async () => {
		day(1, ["here"]);
		expect((await searchLog({ limit: 5 }, { signal: AbortSignal.abort() })).entries).toEqual([]);
		expect(await said({ limit: 5 })).toEqual(["here"]);
	});
	test("passes over a file from when the clock was ahead", async () => {
		day(-300, ["from the future"]);
		day(1, ["a", "b"]);
		expect(await said({ limit: 1 })).toEqual(["b"]);
		expect(await said({ limit: 5 })).toEqual(["b", "a"]);
	});
	test("says about where the log begins", async () => {
		day(6, ["first"]);
		day(1, ["last"]);
		const { oldest } = await searchLog({ limit: 1 });
		const ago = (now - oldest! / 1000) / DAY;
		expect(ago).toBeGreaterThanOrEqual(6);
		expect(ago).toBeLessThan(7);
	});
	test("without a folder only what is in memory", async () => {
		useLogDir(null);
		logger("bot").info("only this");
		expect(await searchLog({ limit: 5 })).toMatchObject({ entries: [{ message: "only this" }], next: null });
	});
});

test("logCounts counts repeats", () => {
	const log = logger("bot");
	log.info("fine");
	log.error("bad");
	log.error("bad");
	log.warn("hm");
	expect(logCounts()).toEqual({ lines: 3, errors: 2, warnings: 1 });
});

test("LogQuerySchema reads the words and names, and refuses nonsense", () => {
	const read = LogQuerySchema.parse({ limit: "50", before: "12", q: " Neon  rain ", names: "player:Player,voice:Voice" });
	expect(read).toMatchObject({ limit: 50, before: 12, words: ["neon", "rain"] });
	expect(read.areaNames.get("voice")).toBe("Voice");
	expect(LogQuerySchema.safeParse({ limit: "0" }).success).toBe(false);
	expect(LogQuerySchema.safeParse({ limit: "5", level: "loud" }).success).toBe(false);
	expect(LogQuerySchema.safeParse({ limit: "5", guild: "../x" }).success).toBe(false);
});

test("parseLines gives null for all of them", () => {
	expect([parseLines("100"), parseLines("9999"), parseLines(undefined), parseLines("x"), parseLines("-1")]).toEqual([100, 200, null, null, null]);
});
