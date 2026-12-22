import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { printedAt, sweepConsoleFile, trimConsoleFile } from "../lib/log/consoleFile";
import { consoleLine, makeEntry } from "../lib/log/entry";

const DAY = 24 * 60 * 60_000;
const now = Date.parse("2026-12-22T12:00:00Z");
const bot = (days: number, text: string) => consoleLine(makeEntry(1, now - days * DAY, "info", "bot", text));
const deploy = (days: number, text: string) => `[deploy ${new Date(now - days * DAY).toISOString()}] ${text}`;
const before = (days: number, text: string) => `T${now - days * DAY} [DISCORD] ${text}`;

const dir = mkdtempSync(join(tmpdir(), "console-"));
const path = join(dir, "bot.log");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const trimmed = async (lines: string[]) => {
	writeFileSync(path, `${lines.join("\n")}\n`);
	const done = await trimConsoleFile(path, now, 30);
	return [done, readFileSync(path, "utf8").split("\n").slice(0, -1)] as const;
};

test("reads the time of each kind of line", () => {
	expect(printedAt(bot(2, "Hi"))).toBe(now - 2 * DAY);
	expect(printedAt(deploy(2, "Hi"))).toBe(now - 2 * DAY);
	expect(printedAt(before(2, "Hi"))).toBe(now - 2 * DAY);
	expect(printedAt(`\u001b[90mT${now}\u001b[39m Hi`)).toBe(now);
	for (const line of ["", "    at f (x.ts:1:2)", "GET /dashboard 200", "2026-12-22 was a day", "T12: hi"]) {
		expect(printedAt(line)).toBeNull();
	}
});

describe("trimConsoleFile", () => {
	test("drops the old lines, with the undated ones after them", async () => {
		const kept = [deploy(29, "Checking"), "GET / 200", bot(1, "Joined voice")];
		expect(await trimmed([before(90, "old"), "more of it", bot(31, "old"), "    at old", ...kept])).toEqual([true, kept]);
	});
	test("leaves a file alone when nothing is old, or nothing says when", async () => {
		const fresh = [bot(3, "a"), "b"];
		expect(await trimmed(fresh)).toEqual([false, fresh]);
		expect(await trimmed(["a", "b"])).toEqual([false, ["a", "b"]]);
	});
	test("empties a file with only old lines", async () => {
		expect(await trimmed([bot(40, "a"), "b"])).toEqual([true, []]);
	});
	test("is not misled by a line dated in the future", async () => {
		const kept = [bot(1, "new")];
		expect(await trimmed([bot(40, "old"), bot(-400, "forged"), ...kept])).toEqual([true, kept]);
	});
	test("finds old lines behind new ones, as a trim that was cut short leaves them", async () => {
		expect(await trimmed([bot(2, "a"), "a2", bot(40, "old"), "old2", bot(3, "b"), bot(50, "old"), bot(1, "c")])).toEqual([
			true, [bot(2, "a"), "a2", bot(3, "b"), bot(1, "c")],
		]);
	});
	test("keeps undated lines at the top", async () => {
		const fresh = ["GET / 200", bot(1, "a")];
		expect(await trimmed(fresh)).toEqual([false, fresh]);
	});
	test("leaves a file alone that this process does not print to", async () => {
		writeFileSync(path, `${bot(40, "old")}\n`);
		expect(await trimConsoleFile(path, now, 30, true)).toBe(false);
		// And trims it from the one that does
		const fd = openSync(path, "a");
		const script = `
			const { trimConsoleFile } = await import(${JSON.stringify(join(import.meta.dir, "../lib/log/consoleFile.ts"))});
			await trimConsoleFile(${JSON.stringify(path)}, ${now}, 30, true);
			console.log("after");`;
		Bun.spawnSync([process.execPath, "-e", script], { stdout: fd, stderr: "ignore", env: { ...process.env, NODE_ENV: "test" } });
		closeSync(fd);
		expect(readFileSync(path, "utf8")).toBe("after\n");
	});
	test("a missing file is told once, and only when one was named", async () => {
		const said = spyOn(console, "log").mockImplementation(() => {});
		const before = process.env.AMHRA_CONSOLE_LOG;
		try {
			process.env.AMHRA_CONSOLE_LOG = join(dir, "none.log");
			await sweepConsoleFile();
			await sweepConsoleFile();
			// Only its own line: a late save from another test file may print too
			expect(said.mock.calls.filter(([line]) => String(line).includes("AMHRA_CONSOLE_LOG"))).toHaveLength(1);
		} finally {
			if (before === undefined) delete process.env.AMHRA_CONSOLE_LOG;
			else process.env.AMHRA_CONSOLE_LOG = before;
			said.mockRestore();
		}
	});

	test("keeps the file its writers have open, and what they add meanwhile", async () => {
		const old = Array.from({ length: 20_000 }, (_, i) => bot(40, `old ${i}`));
		const kept = Array.from({ length: 40_000 }, (_, i) => bot(5, `né ${i}`));
		writeFileSync(path, `${[...old, ...kept].join("\n")}\n`);
		const inode = statSync(path).ino;
		const fd = openSync(path, "a");
		const added: string[] = [];
		const add = () => {
			added.push(bot(0, `added ${added.length}`));
			writeSync(fd, `${added.at(-1)}\n`);
		};
		const adding = setInterval(add, 1);
		expect(await trimConsoleFile(path, now, 30)).toBe(true);
		clearInterval(adding);
		add();
		closeSync(fd);
		expect(added.length).toBeGreaterThan(1);
		expect(statSync(path).ino).toBe(inode);
		expect(readFileSync(path, "utf8")).toBe(`${[...kept, ...added].join("\n")}\n`);
	});
});
