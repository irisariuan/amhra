import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CustomClient } from "../lib/custom";
import { Language } from "../lib/interaction";
import { provideSetting, readSetting } from "../lib/setting";
import { bringBot } from "../lib/voice/bringBot";
import { dropUnplayable } from "../lib/voice/cache";
import { botForCaller } from "../lib/voice/callerBot";
import { joinVoice, VoiceUnavailable } from "../lib/voice/core";
import { missingVoicePrograms, voiceProblem } from "../lib/voice/native";
import { Sidecar } from "../lib/voice/sidecar";
import * as sidecarModule from "../lib/voice/sidecar";

/** The Rust voice is the only one: without it the bot has to say so, and songs only the old one could play go. */

const dir = mkdtempSync(join(tmpdir(), "amhra-voice-"));
const saved = readSetting();
const program = (name: string, body: string) => {
	const path = join(dir, name);
	writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return path;
};
const nowhere = join(dir, "nowhere");
const there = program("there", "exit 0");
afterEach(() => provideSetting(saved));

describe("what is wrong with the voice", () => {
	// Another test file may have left a pool behind
	const running = spyOn(sidecarModule, "runningSidecar").mockReturnValue(null);
	afterAll(() => running.mockRestore());

	test("a missing program is named; the fetcher is not needed with the cache off", () => {
		provideSetting({ ...saved, NATIVE_VOICE_BIN: there, NATIVE_FETCH_BIN: nowhere, NATIVE_NO_CACHE: false });
		expect(voiceProblem()).toBe("missing");
		expect(missingVoicePrograms()).toEqual([nowhere]);
		provideSetting({ ...saved, NATIVE_VOICE_BIN: there, NATIVE_FETCH_BIN: nowhere, NATIVE_NO_CACHE: true });
		expect(voiceProblem()).toBeNull();
		provideSetting({ ...saved, NATIVE_VOICE_BIN: nowhere, NATIVE_FETCH_BIN: there });
		expect(voiceProblem()).toBe("missing");
	});

	test("one that is there but does not stay up is failing", () => {
		provideSetting({ ...saved, NATIVE_VOICE_BIN: there, NATIVE_FETCH_BIN: there });
		running.mockReturnValueOnce({ failing: true } as never);
		expect(voiceProblem()).toBe("failing");
	});
});

test("whoever asks for music or a bot is told, in their language, and no channel is joined", async () => {
	provideSetting({ ...saved, NATIVE_VOICE_BIN: nowhere });
	const channel = { id: "c", guild: { id: "g" } } as never;
	const client = { player: new Map() } as unknown as CustomClient;
	const said = [Language.English, Language.Japanese, Language.Korean, Language.TraditionalChinese].map((language) => {
		const bot = botForCaller(client, { id: "g" } as never, channel, language);
		return "refusal" in bot ? bot.refusal : "";
	});
	expect(said[0]).toContain("voice program is missing");
	expect(new Set(said).size).toBe(4);
	expect(await bringBot(client, channel, { language: Language.English, textChannel: null })).toEqual({ refused: "no-voice" });
	expect(() => joinVoice(channel)).toThrow(VoiceUnavailable);
});

describe("a sidecar that dies", () => {
	const exited = (sidecar: Sidecar) => new Promise((resolve) => sidecar.once("exited", resolve));

	test("while it connects, the server it was to join hears of it", async () => {
		const sidecar = new Sidecar([], () => program("dies", "sleep 0.1; exit 3"));
		const lost: unknown[] = [];
		sidecar.on("disconnected", (event) => lost.push(event));
		sidecar.start();
		expect(sidecar.send({ type: "connect", guildId: "1" } as never)).toBe(true);
		await exited(sidecar);
		expect(lost).toEqual([{ type: "disconnected", guildId: "1", reason: "sidecar exited (3)" }]);
		expect(sidecar.failing).toBe(true);
		// Nothing takes the next one until it is back
		expect(sidecar.send({ type: "connect", guildId: "2" } as never)).toBe(false);
		sidecar.stop();
	});

	test.each([
		["is not there", () => nowhere],
		["is no program", () => {
			const path = join(dir, "garbage");
			writeFileSync(path, Buffer.alloc(64, 1), { mode: 0o755 });
			return path;
		}],
	])("one that %s", async (_name, binary) => {
		const sidecar = new Sidecar([], binary);
		sidecar.start();
		await exited(sidecar);
		expect(sidecar.failing).toBe(true);
		sidecar.stop();
	});
});

test("songs only the old voice could play leave the cache, with their index", async () => {
	const cache = join(dir, "cache");
	mkdirSync(cache);
	const webm = Buffer.concat([Buffer.from("1a45dfa3", "hex"), Buffer.from("song")]);
	writeFileSync(join(cache, "aaaaaaaaaaa.music"), webm);
	writeFileSync(join(cache, "bbbbbbbbbbb.music"), "\0\0\0 ftypdash");
	writeFileSync(join(cache, "bbbbbbbbbbb.idx"), "index");
	writeFileSync(join(cache, "ccccccccccc.temp.music"), "\0\0\0 ftyp");
	expect(await dropUnplayable(cache)).toBe(1);
	const left = [...new Bun.Glob("*").scanSync(cache)].sort();
	expect(left).toEqual(["aaaaaaaaaaa.music", "ccccccccccc.temp.music"]);
	rmSync(dir, { recursive: true, force: true });
});
