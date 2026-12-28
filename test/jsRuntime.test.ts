import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsRuntimeArgs, jsRuntimes } from "../lib/voice/jsRuntime";
import { updateCommand } from "../lib/voice/ytdlp";
import { nativeFetch } from "../lib/voice/nativeFetch";
import { provideSetting, readSetting } from "../lib/setting";

const saved = { ...readSetting() };
let dir: string;

function program(path: string, body = "#!/bin/sh\n") {
	writeFileSync(path, body);
	chmodSync(path, 0o755);
	return path;
}

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "amhra-js-runtime-"));
});

afterAll(() => {
	provideSetting(saved);
	rmSync(dir, { recursive: true, force: true });
});

describe("JavaScript runtimes for yt-dlp", () => {
	test("finds what is installed, best first, and the one running the bot", () => {
		const bin = join(dir, "bin");
		mkdirSync(join(bin, "node"), { recursive: true }); // a folder is not a runtime
		const deno = program(join(bin, "deno"));
		writeFileSync(join(bin, "bun"), ""); // not executable
		const running = program(join(dir, "bun"));

		expect(jsRuntimes([bin], running)).toEqual([`deno:${deno}`, `bun:${running}`]);
		expect(jsRuntimes([join(dir, "nowhere")], "/nowhere/amhra")).toEqual([]);
	});

	test("turns them into yt-dlp arguments", () => {
		expect(jsRuntimeArgs(["node:/a/node", "bun:/b/bun"])).toEqual([
			"--js-runtimes",
			"node:/a/node",
			"--js-runtimes",
			"bun:/b/bun",
		]);
		expect(jsRuntimeArgs([])).toEqual([]);
	});

	test("the fetcher is told about them", async () => {
		// Fails with what it was given, one line, so the error carries it back.
		const fake = program(
			join(dir, "fake-fetch"),
			`#!/bin/sh\necho "{\\"ok\\":false,\\"error\\":\\"$(echo "$YTDLP_JS_RUNTIMES" | tr '\\n' ' ')\\"}"\nexit 1\n`,
		);
		provideSetting({ ...saved, USE_NATIVE_FETCH: true, NATIVE_FETCH_BIN: fake });
		const error = await nativeFetch("jsRuntime01").catch((e: Error) => e);
		expect(jsRuntimes().length).toBeGreaterThan(0);
		expect(String(error)).toContain(jsRuntimes().join(" "));
	});
});

test("the updater installs EJS in the active uv tool environment", () => {
	const bin = join(dir, "uv-tool", "bin");
	mkdirSync(bin, { recursive: true });
	program(join(bin, "yt-dlp"));
	expect(updateCommand(bin)).toEqual(["pip3", ["install", "--upgrade", "yt-dlp[default]"]]);
	writeFileSync(join(bin, "..", "uv-receipt.toml"), "");
	expect(updateCommand(bin)).toEqual(["uv", [
		"pip", "install", "--python", join(realpathSync(bin), "python"), "--upgrade", "yt-dlp[default]",
	]]);
});
