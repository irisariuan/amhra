import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { borrowGuest, guestFile } from "../lib/voice/guestCookies";
import { youtubeRoutes } from "../lib/voice/youtubeProxy";
import { runYtdlp } from "../lib/voice/ytdlpProcess";

const path = process.env.PATH;
const cwd = process.cwd();
let dir: string;
let file: string;

const jar = (value: string) => `# Netscape HTTP Cookie File\n\n.youtube.com\tTRUE\t/\tTRUE\t4000000000\tVISITOR_INFO1_LIVE\t${value}\n`;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "amhra-guests-"));
	process.chdir(dir);
	file = guestFile({ label: "" });
	mkdirSync(dirname(file), { recursive: true });
	// Refuses the guest called "bad", and becomes "new" when it has none.
	writeFileSync(
		join(dir, "yt-dlp"),
		`#!/bin/sh
while [ "$1" != --cookies ]; do
  [ "$1" = gone ] && gone=1
  shift
done
echo run >> "${dir}/runs"
[ -n "$gone" ] && { echo "ERROR: Video unavailable" >&2; exit 1; }
[ -f "$2" ] || printf '${jar("new").replaceAll("\n", "\\n").replaceAll("\t", "\\t")}' > "$2"
if grep -q bad "$2"; then echo "ERROR: Sign in to confirm you're not a bot" >&2; exit 1; fi
echo audio
`,
	);
	chmodSync(join(dir, "yt-dlp"), 0o755);
	process.env.PATH = `${dir}:${path}`;
});
afterEach(() => {
	process.chdir(cwd);
	process.env.PATH = path;
	rmSync(dir, { recursive: true, force: true });
});

async function run(...args: string[]) {
	const ytdlp = runYtdlp(args);
	let text = "";
	for await (const chunk of ytdlp.stdout) text += chunk;
	const runs = readFileSync(join(dir, "runs"), "utf8").trim().split("\n").length;
	return { text, code: await ytdlp.exitCode, runs };
}

test("each way out has a file of its own, the same as in guest.rs", () => {
	const names = youtubeRoutes("direct,http://user:a@h.example:8080,socks5h://[::1]").map((route) => guestFile(route, ""));
	expect(names).toEqual(["guests/1ef2d34570fda3fc.txt", "guests/ab93126791cae70a.txt", "guests/06966b20594129b1.txt"]);
	expect(guestFile(youtubeRoutes("http://user:b@h.example:8080")[0], "")).toBe(names[1]);
});

test("a new guest is kept once YouTube answered, and used again", async () => {
	expect(await run()).toEqual({ text: "audio\n", code: 0, runs: 1 });
	expect(readFileSync(file, "utf8")).toBe(jar("new"));
	writeFileSync(file, jar("mine"));
	await run();
	expect(readFileSync(file, "utf8")).toBe(jar("mine"));
	expect(readdirSync(dirname(file))).toHaveLength(1);
});

test("a refused one is replaced in the same download", async () => {
	writeFileSync(file, jar("bad"));
	expect(await run()).toEqual({ text: "audio\n", code: 0, runs: 2 });
	expect(readFileSync(file, "utf8")).toBe(jar("new"));
});

test("a video that is gone says nothing about the guest", async () => {
	writeFileSync(file, jar("mine"));
	expect(await run("gone")).toEqual({ text: "", code: 1, runs: 1 });
	expect(existsSync(file)).toBe(true);
});

test("an account uses a disposable direct-only copy and never replaces the guest", async () => {
	const previous = process.env.YOUTUBE_COOKIES_FILE;
	const account = join(dir, "account.txt");
	writeFileSync(file, jar("visitor"));
	writeFileSync(account, jar("bad"));
	process.env.YOUTUBE_COOKIES_FILE = account;
	try {
		const direct = borrowGuest(youtubeRoutes("direct")[0]);
		const copy = direct.args.at(-1)!;
		expect(copy).not.toBe(account);
		expect(readFileSync(copy, "utf8")).toBe(jar("bad"));
		writeFileSync(copy, jar("changed"));
		direct.settle("answered");
		expect(existsSync(copy)).toBe(false);
		expect(readFileSync(file, "utf8")).toBe(jar("visitor"));
		expect(readFileSync(account, "utf8")).toBe(jar("bad"));
		const proxy = borrowGuest(youtubeRoutes("http://localhost:8080")[0]);
		expect(existsSync(proxy.args.at(-1)!)).toBe(false);
		proxy.settle("failed");
		expect(await run()).toEqual({ text: "", code: 1, runs: 1 });
		expect(readFileSync(account, "utf8")).toBe(jar("bad"));
	} finally {
		if (previous === undefined) delete process.env.YOUTUBE_COOKIES_FILE;
		else process.env.YOUTUBE_COOKIES_FILE = previous;
	}
});
