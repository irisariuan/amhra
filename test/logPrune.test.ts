import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneLogs, useLogDir } from "../lib/log/prune";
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
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	test("rewrites only the files that had old lines", () => {
		writeFileSync(join(dir, "dcblog.log"), `T${old}: old\nT${fresh}: new\n`);
		writeFileSync(join(dir, "error.log"), `T${fresh}: kept\n`);
		writeFileSync(join(dir, "notes.txt"), `T${old}: not a log\n`);
		useLogDir(dir);
		expect(pruneLogs(now, 30)).toBe(1);
		expect(readFileSync(join(dir, "dcblog.log"), "utf8")).toBe(`T${fresh}: new\n`);
		expect(readFileSync(join(dir, "error.log"), "utf8")).toBe(`T${fresh}: kept\n`);
		expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe(`T${old}: not a log\n`);
	});
});
