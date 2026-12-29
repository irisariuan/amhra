/**
 * Try the browser downloader on one song, outside the bot:
 *
 *   bun tools/browserFetch.ts <video id> [folder]
 *
 * It works in a fresh checkout too, where BROWSER_BIN in the environment names
 * the browser when it is not found by itself. It uses its own signed-out browser profile (cache/browser), never yours.
 */
import { existsSync, mkdirSync } from "node:fs";
import { type Setting, provideSetting } from "../lib/setting";
import { browserFetch, findBrowser, stopBrowser } from "../lib/voice/browserFetch";

const [id, dir = "cache"] = process.argv.slice(2);
if (!/^[\w-]{11}$/.test(id ?? "")) {
	console.error("usage: bun tools/browserFetch.ts <video id> [folder]");
	process.exit(2);
}
if (!existsSync("data/setting.json")) provideSetting({ BROWSER_BIN: process.env.BROWSER_BIN } as Setting);
mkdirSync(dir, { recursive: true });
console.log(`Browser: ${findBrowser() ?? "none found"}`);
async function run() {
	const started = Date.now();
	try {
		const { title, bytes, durationMs } = await browserFetch(id, dir);
		console.log(`Got "${title}": ${(durationMs / 1000).toFixed(1)} s of audio, ${(bytes / 1024 / 1024).toFixed(2)} MB, in ${((Date.now() - started) / 1000).toFixed(1)} s`);
	} catch (error) {
		console.error(`Failed: ${(error as Error).message}`);
		process.exitCode = 1;
	} finally {
		stopBrowser();
	}
}

void run();
