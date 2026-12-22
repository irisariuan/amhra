import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useLogDir } from "../lib/log/logger";
import { dayIsOver, pruneLogs } from "../lib/log/prune";
import { trimLog } from "../lib/privacyPlan";

const DAY = 24 * 60 * 60 * 1000;
const now = 1_800_000_000_000;
const old = now - 31 * DAY;
const fresh = now - 2 * DAY;

describe("trimLog", () => {
	test("drops lines older than the keep, with their continuation lines", () => {
		const text = `T${old}: old\nstill old\nT${fresh}: new\nmore new\n`;
		expect(trimLog(text, now, 30)).toBe(`T${fresh}: new\nmore new\n`);
	});
	test("returns null when nothing is dropped", () => {
		expect(trimLog(`T${fresh}: new\n`, now, 30)).toBeNull();
		expect(trimLog("", now, 30)).toBeNull();
	});
	test("empties a file of only old lines", () => {
		expect(trimLog(`T${old}: a\nT${old}: b\n`, now, 30)).toBe("");
	});
});

describe("pruneLogs", () => {
	const dir = mkdtempSync(join(tmpdir(), "logs-"));
	afterAll(() => {
		useLogDir(null);
		rmSync(dir, { recursive: true, force: true });
	});
	test("rewrites only the files that had old lines", async () => {
		writeFileSync(join(dir, "dcblog.log"), `T${old}: old\nT${fresh}: new\n`);
		writeFileSync(join(dir, "error.log"), `T${fresh}: kept\n`);
		writeFileSync(join(dir, "notes.txt"), `T${old}: not a log\n`);
		useLogDir(dir);
		expect(await pruneLogs(now, 30)).toBe(1);
		expect(readFileSync(join(dir, "dcblog.log"), "utf8")).toBe(`T${fresh}: new\n`);
		expect(readFileSync(join(dir, "error.log"), "utf8")).toBe(`T${fresh}: kept\n`);
		expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe(`T${old}: not a log\n`);
		expect(readdirSync(dir).sort()).toEqual(["dcblog.log", "error.log", "notes.txt"]);
	});

	test("deletes a day's file once its keep is over, and no sooner", async () => {
		const name = (time: number) => `${new Date(time).toISOString().slice(0, 10)}.jsonl`;
		writeFileSync(join(dir, name(now - 31 * DAY)), "{}\n");
		writeFileSync(join(dir, name(now - 29 * DAY)), "{}\n");
		useLogDir(dir);
		expect(await pruneLogs(now, 30)).toBe(1);
		expect(readdirSync(dir).filter((file) => file.endsWith(".jsonl"))).toEqual([name(now - 29 * DAY)]);
		// Counted from the start of the day: nothing in it is kept a minute over
		const day = Date.parse("2026-12-01");
		expect(dayIsOver("2026-12-01.jsonl", day + 30 * DAY - 1, 30)).toBe(false);
		expect(dayIsOver("2026-12-01.jsonl", day + 30 * DAY, 30)).toBe(true);
		expect(dayIsOver("main.log", day + 90 * DAY, 30)).toBe(false);
	});

	test("trims a log bigger than one read, the same as trimLog", async () => {
		const lines: string[] = [];
		for (let i = 0; i < 20_000; i++) lines.push(`T${i < 12_000 ? old : fresh}: line ${i}`, `more ${i}`);
		const text = `${lines.join("\n")}\n`;
		writeFileSync(join(dir, "big.log"), text);
		useLogDir(dir);
		await pruneLogs(now, 30);
		expect(readFileSync(join(dir, "big.log"), "utf8")).toBe(trimLog(text, now, 30) as string);
	});
});
