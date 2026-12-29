/**
 * Try the browser downloader on one song, outside the bot:
 *
 *   bun tools/browserFetch.ts <video id> [folder] [--without-check]
 *
 * It uses its own signed-out browser profile (cache/browser), never yours.
 * It works in a fresh checkout too, where BROWSER_BIN in the environment names
 * the browser when it is not found by itself.
 *
 * `--without-check` keeps the browser from loading YouTube's "are you human"
 * script, to see whether the audio is given without it.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Setting, provideSetting, readSetting } from "../lib/setting";
import { type Watcher, browserFetch, findBrowser, stopBrowser } from "../lib/voice/browserFetch";

const args = process.argv.slice(2);
const withoutCheck = args.includes("--without-check");
const [id, dir = "cache"] = args.filter((arg) => arg !== "--without-check");
if (!/^[\w-]{11}$/.test(id ?? "")) {
	console.error("usage: bun tools/browserFetch.ts <video id> [folder] [--without-check]");
	process.exit(2);
}

const started = Date.now();
const say = (text: string) => console.log(`${((Date.now() - started) / 1000).toFixed(0).padStart(4)} s  ${text}`);

/** One line at each new step, and every few seconds while the song plays */
let last = 0;
const watch: Watcher = (doing, state, audioMs = 0) => {
	if (doing !== "playing") return say(doing);
	if (Date.now() - last < 3_000) return;
	last = Date.now();
	if (!state) return say("waiting for the page");
	if (state.ad) return say("an advert is playing");
	const have = `${(audioMs / 1000).toFixed(0)} of ${state.seconds} s of audio saved`;
	const player = state.playing ? `player at ${state.at.toFixed(0)} s, loaded to ${state.loaded.toFixed(0)} s` : "player not started";
	say(`${have}; ${player}; YouTube says ${state.status ?? "nothing yet"}${state.error ? `; error ${state.error}` : ""}`);
};

/** A stand-in for the browser that starts it unable to find Google's scripts */
function blockCheck(browser: string) {
	const path = join(tmpdir(), "amhra-browser-without-check.sh");
	writeFileSync(path, `#!/bin/sh\nexec '${browser.replaceAll("'", "'\\''")}' --host-resolver-rules="MAP www.google.com 127.0.0.1" "$@"\n`, { mode: 0o755 });
	return path;
}

async function run() {
	if (!existsSync("data/setting.json")) provideSetting({ BROWSER_BIN: process.env.BROWSER_BIN } as Setting);
	mkdirSync(dir, { recursive: true });
	const browser = findBrowser();
	console.log(`Browser: ${browser ?? "none found"}${withoutCheck ? ", without YouTube's check" : ""}`);
	if (browser && withoutCheck) provideSetting({ ...readSetting(), BROWSER_BIN: blockCheck(browser) });
	try {
		const { title, bytes, durationMs } = await browserFetch(id, dir, undefined, watch);
		say(`Got "${title}": ${(durationMs / 1000).toFixed(1)} s of audio, ${(bytes / 1024 / 1024).toFixed(2)} MB`);
	} catch (error) {
		say(`Failed: ${(error as Error).message}`);
		process.exitCode = 1;
	} finally {
		stopBrowser();
	}
}

void run();
