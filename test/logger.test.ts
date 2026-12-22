import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consoleLine, makeEntry, parseLogFile, readProgramLine } from "../lib/log/entry";
import {
	configureLog,
	flushLog,
	loadLog,
	logger,
	onLog,
	recentLog,
	resetLog,
	troubleSince,
	useLogDir,
} from "../lib/log/logger";

const start = Date.parse("2026-12-22T09:00:00Z");
const log = logger("player");
let quiet: { mockRestore(): void }[] = [];

beforeEach(() => {
	resetLog();
	setSystemTime(start);
	quiet = [spyOn(console, "log").mockImplementation(() => {}), spyOn(console, "error").mockImplementation(() => {})];
});
afterEach(() => {
	setSystemTime();
	for (const spy of quiet) spy.mockRestore();
	configureLog({ detail: () => false, size: () => 0 });
	useLogDir(null);
	resetLog();
});

describe("makeEntry", () => {
	test("puts an error's message on the line and its stack in the detail", () => {
		const error = new Error("fetch failed", { cause: new Error("connect ECONNREFUSED") });
		const entry = makeEntry(1, start, "error", "download", "Could not read it", { error, guild: "1" });
		expect(entry.message).toBe("Could not read it: fetch failed (connect ECONNREFUSED)");
		expect(entry.detail).toContain("logger.test.ts");
		expect(entry.guildId).toBe("1");
	});
	test("keeps the line to one line, without colours, and cuts a long one", () => {
		const entry = makeEntry(1, start, "info", "bot", "\u001b[31mred\u001b[39m one\ntwo");
		expect(entry.message).toBe("red one");
		expect(entry.detail).toBe("red one\ntwo");
		expect(makeEntry(1, start, "info", "bot", "x".repeat(900)).message).toHaveLength(500);
	});
	test("takes any kind of thrown value", () => {
		const said = (error: unknown) => makeEntry(1, start, "warn", "bot", "Failed", { error }).message;
		expect(said("text")).toBe("Failed: text");
		expect(said({ code: 5 })).toBe('Failed: {"code":5}');
		expect(said(null)).toBe("Failed: null");
	});
	test("prints level, area, message and server", () => {
		const line = consoleLine(makeEntry(1, start, "warn", "voice", "Lost it", { guild: "42" }));
		expect(line).toMatch(/^2026-12-22 \d\d:\d\d:00 WARN {2}voice {5}Lost it \[42\]$/);
	});
});

describe("logging", () => {
	test("counts the same line up instead of repeating it, for a minute", () => {
		const heard: (number | undefined)[] = [];
		const stop = onLog((entry) => heard.push(entry.count));
		log.warn("Stalled", { guild: "1" });
		setSystemTime(start + 5_000);
		log.warn("Stalled", { guild: "1" });
		log.warn("Stalled", { guild: "2" });
		setSystemTime(start + 61_000);
		log.warn("Stalled", { guild: "1" });
		stop();
		expect(heard).toEqual([undefined, 2, undefined, undefined]);
		expect(recentLog().map((entry) => [entry.guildId, entry.count])).toEqual([["1", 2], ["2", undefined], ["1", undefined]]);
		expect(recentLog()[0].lastTime).toBe(start + 5_000);
		expect(troubleSince()).toEqual({ errors: 0, warnings: 4 });
	});

	test("shows what the latest repeat sent", () => {
		log.info("Changed the volume", { detail: "40" });
		log.info("Changed the volume", { detail: "55" });
		expect(recentLog()).toHaveLength(1);
		expect(recentLog()[0].detail).toBe("55");
	});

	test("keeps debug lines only when asked to", () => {
		log.debug("step");
		configureLog({ detail: () => true });
		log.debug("step");
		expect(recentLog()).toHaveLength(1);
	});

	test("holds only as many lines as set, and still counts the day's errors", () => {
		configureLog({ size: () => 3 });
		for (let i = 0; i < 10; i++) log.error(`E${i}`);
		expect(recentLog().map((entry) => entry.message)).toEqual(["E7", "E8", "E9"]);
		expect(troubleSince()).toEqual({ errors: 10, warnings: 0 });
		expect(troubleSince(start + 25 * 60 * 60_000)).toEqual({ errors: 0, warnings: 0 });
	});
});

describe("files", () => {
	test("carry the log over a restart, repeats as one line, ids still rising", async () => {
		const dir = mkdtempSync(join(tmpdir(), "log-"));
		try {
			useLogDir(dir);
			log.error("Broke");
			await flushLog();
			setSystemTime(start + 1_000);
			log.error("Broke");
			log.info("Fine");
			await flushLog();
			expect(readdirSync(dir)).toEqual(["2026-12-22.jsonl"]);
			// Cut short by a crash
			writeFileSync(join(dir, "2026-12-21.jsonl"), '{"id":1,"time":1,"lev');

			const before = recentLog().at(-1)?.id ?? 0;
			resetLog();
			await loadLog();
			expect(recentLog().map((entry) => [entry.message, entry.count])).toEqual([["Broke", 2], ["Fine", undefined]]);
			expect(troubleSince()).toEqual({ errors: 2, warnings: 0 });
			// Even with the clock set back
			setSystemTime(start - 60_000);
			log.info("After");
			expect(recentLog().at(-1)?.id).toBeGreaterThan(before);
			await flushLog();
			expect(parseLogFile(readFileSync(join(dir, "2026-12-22.jsonl"), "utf8"))).toHaveLength(3);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("readProgramLine", () => {
	test("tells trouble from commentary, and finds the server", () => {
		const guild = "123456789012345678";
		expect(readProgramLine(`[${guild}] voice: saved wake clip a.wav`)).toEqual({ level: "debug", text: "voice: saved wake clip a.wav", guild });
		expect(readProgramLine(`[${guild}] voice: behind, dropped 3 phrases`).level).toBe("warn");
		expect(readProgramLine("voice commands: wake word models loaded in 1.2s").level).toBe("info");
		expect(readProgramLine("speech is off: no model").level).toBe("warn");
		expect(readProgramLine("failed to write event: broken pipe").level).toBe("warn");
	});
});
