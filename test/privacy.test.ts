import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agree } from "../lib/agreement";
import { exportUserData, forget, privacyReport, setPrivacy } from "../lib/privacy";
import { sayLink, useSongLinkFile } from "../lib/songLinks";
import { flushModLog, modLog, useModLogDir } from "../lib/modLog";
import {
	clipOwner,
	clipsToDrop,
	keptNotes,
	PRIVACY_DEFAULTS,
	parseForgotten,
	resolveChoices,
	topCommands,
	trimUsage,
	turnedOff,
} from "../lib/privacyPlan";
import { recordUsage, usageOf, useUsageFile } from "../lib/usageHistory";
import { everyoneRefusing } from "../lib/privacyChoices";
import { useUserSettingFile } from "../lib/userSetting";
import { listensOf, recordListen, useHistoryFile } from "../lib/voice/listenHistory";
import { clipsOf, FORGOTTEN_FILE, sweepClips, useClipsDir } from "../lib/voice/wakeClips";

const DAY = 24 * 60 * 60 * 1000;
const dir = mkdtempSync(join(tmpdir(), "privacy-"));
const clips = join(dir, "clips");
mkdirSync(clips);
useUserSettingFile(join(dir, "users.json"));
useUsageFile(join(dir, "usage.json"));
useHistoryFile(join(dir, "listens.json"));
useClipsDir(clips);
useModLogDir(join(dir, "modLog"));
useSongLinkFile(join(dir, "songLinks.json"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("privacy choices", () => {
	test("listen history, usage history and voice clips are on by default; log words are off", () => {
		expect(PRIVACY_DEFAULTS).toEqual({
			voiceCommands: true,
			listenHistory: true,
			usageHistory: true,
			wakeClips: true,
			transcriptLogs: false,
			voiceMemory: true,
			chatContext: true,
		});
		expect(resolveChoices(undefined)).toEqual(PRIVACY_DEFAULTS);
	});

	test("saved choices win, and junk is ignored", () => {
		const saved = { wakeClips: true, voiceMemory: "yes" } as unknown as Record<string, boolean>;
		expect(resolveChoices(saved)).toEqual({ ...PRIVACY_DEFAULTS, wakeClips: true });
	});

	test("turning a kept thing off deletes it, even if it was already off", () => {
		expect(turnedOff({ listenHistory: false, transcriptLogs: false, wakeClips: false })).toEqual([
			"listenHistory",
			"wakeClips",
		]);
		expect(turnedOff({ listenHistory: true })).toEqual([]);
	});
});

describe("wake clip names and notes", () => {
	test("a clip's name says whose it is and when", () => {
		expect(clipOwner("1-42-1700000000000.wav")).toEqual({ guildId: "1", userId: "42", at: 1700000000000, near: false });
		expect(clipOwner("1-42-1700000000000-near.wav")?.near).toBe(true);
		expect(clipOwner("clips.tsv")).toBeNull();
	});

	test("old clips and clips of the forgotten are dropped", () => {
		const now = 100 * DAY;
		const names = [`1-1-${now - 91 * DAY}.wav`, `1-1-${now - DAY}.wav`, `1-2-${now - DAY}.wav`, "notes.tsv"];
		const dropped = clipsToDrop(names, { now, keepDays: 90, drop: (user) => user === "2" });
		expect([...dropped]).toEqual([`1-1-${now - 91 * DAY}.wav`, `1-2-${now - DAY}.wav`]);
		// 0 keeps them however old.
		expect(clipsToDrop(names, { now, keepDays: 0 }).size).toBe(0);
	});

	test("notes naming a dropped clip in any column go", () => {
		const lines = ["a.wav\tEMHARA", "a-near.wav\ta.wav\t0.4\t200", "b.wav\tcommand", ""];
		expect(keptNotes(lines, new Set(["a.wav"]))).toEqual(["b.wav\tcommand"]);
	});

	test("forgotten.txt keeps the latest time per person", () => {
		const forgotten = parseForgotten("5\t100\n5\t300\n6\nbad\t1\n7\tnope\n");
		expect(forgotten.get("5")).toBe(300);
		expect(forgotten.get("6")).toBe(Number.POSITIVE_INFINITY);
		expect(forgotten.has("7")).toBe(false);
	});
});

describe("usage history", () => {
	test("nothing is kept for someone who turned it off", () => {
		setPrivacy("100", { usageHistory: false });
		recordUsage("100", { kind: "slash", name: "play" });
		expect(usageOf("100")).toEqual([]);
	});

	test("kept for someone who never chose: on by default", () => {
		recordUsage("102", { kind: "slash", name: "play" });
		expect(usageOf("102")).toHaveLength(1);
	});

	test("the sidecar is told who said no to voice clips, not who said yes", () => {
		setPrivacy("103", { wakeClips: false });
		expect(everyoneRefusing("wakeClips")).toContain("103");
		// 102 never chose, so is not listed, and is kept.
		expect(everyoneRefusing("wakeClips")).not.toContain("102");
	});

	test("kept for someone who did, and summed", () => {
		setPrivacy("101", { usageHistory: true });
		recordUsage("101", { kind: "slash", name: "play", guildId: "g" }, 1_000);
		recordUsage("101", { kind: "voice", name: "play" }, 2_000);
		recordUsage("101", { kind: "slash", name: "skip" }, 3_000);
		expect(usageOf("101", 3_000)).toHaveLength(3);
		expect(topCommands(usageOf("101", 3_000))).toEqual([
			{ name: "play", count: 2 },
			{ name: "skip", count: 1 },
		]);
	});

	test("trimmed to 90 days and the most kept", () => {
		const now = 200 * DAY;
		const events = [{ at: now - 91 * DAY }, { at: now - DAY }, { at: now }];
		expect(trimUsage(events, now)).toEqual(events.slice(1));
		expect(trimUsage(events, now, 90, 1)).toEqual([{ at: now }]);
	});

	test("turning it off deletes it", () => {
		const { deleted } = setPrivacy("101", { usageHistory: false });
		expect(deleted.uses).toBe(3);
		expect(usageOf("101")).toEqual([]);
	});
});

describe("wake clips on disk", () => {
	const now = Date.now();
	const write = (name: string) => writeFileSync(join(clips, name), "RIFF");

	test("turning voice clips off deletes the person's clips and notes them for amhra-wake", () => {
		setPrivacy("200", { wakeClips: true });
		write(`1-200-${now - 1000}.wav`);
		write(`1-200-${now - 1000}-near.wav`);
		write(`1-201-${now - 1000}.wav`);
		writeFileSync(join(clips, "clips.tsv"), `1-200-${now - 1000}.wav\tEMHARA\n1-201-${now - 1000}.wav\tEMHARA\n`);
		expect(clipsOf("200")).toBe(2);
		const { deleted } = setPrivacy("200", { wakeClips: false });
		expect(deleted.clips).toBe(2);
		expect(clipsOf("200")).toBe(0);
		expect(clipsOf("201")).toBe(1);
		expect(readFileSync(join(clips, "clips.tsv"), "utf8")).toBe(`1-201-${now - 1000}.wav\tEMHARA\n`);
		expect(readFileSync(join(clips, FORGOTTEN_FILE), "utf8")).toMatch(/^200\t\d+$/m);
	});

	test("the sweep deletes clips past their keep, and late clips of the forgotten", () => {
		write(`1-201-${now - 100 * DAY}.wav`);
		// Saved as 200 asked for theirs to go, before the sidecar heard.
		write(`1-200-${now - 2000}.wav`);
		expect(sweepClips(now, 90)).toBe(2);
		expect(existsSync(join(clips, `1-201-${now - 1000}.wav`))).toBe(true);
		expect(clipsOf("200")).toBe(0);
	});

	test("clips saved after they turn it on again are kept", () => {
		setPrivacy("200", { wakeClips: true });
		write(`1-200-${now + 60_000}.wav`);
		sweepClips(now + 120_000, 90);
		expect(clipsOf("200")).toBe(1);
	});
});

describe("report, export and forget", () => {
	test("the report counts what is kept", () => {
		setPrivacy("300", { listenHistory: true, usageHistory: true });
		recordListen("g", ["300"], { url: "https://youtu.be/aaaaaaaaaaa", title: "A", channel: "B", durationSec: 100 });
		recordUsage("300", { kind: "slash", name: "play" });
		const report = privacyReport("300");
		expect(report.choices.listenHistory).toBe(true);
		expect(report.stored).toEqual({ listens: 1, uses: 1, clips: 0 });
	});

	test("the report says voice commands wait until they agree", () => {
		expect(privacyReport("310").agreed).toBe(false);
		expect(privacyReport("310").choices.voiceCommands).toBe(true);
		agree("310");
		expect(privacyReport("310").agreed).toBe(true);
	});

	test("the export holds everything", () => {
		modLog("1000001", "skipped", { userId: "300" });
		flushModLog();
		sayLink({ id: "aaaaaaaaaaa", title: "Some video" }, "300", { wrong: "r1" });
		const data = exportUserData("300");
		expect(data.songLinks).toMatchObject([{ videoId: "aaaaaaaaaaa", reported: ["r1"] }]);
		expect(data.moderationLog.map((entry) => entry.kind)).toEqual(["skipped"]);
		expect(data.userId).toBe("300");
		expect(data.listenHistory).toHaveLength(1);
		expect(data.usageHistory).toHaveLength(1);
	});

	test("forgetting all deletes it and keeps the choices", () => {
		expect(forget("300", "all")).toEqual({ listens: 1, uses: 1, clips: 0, modLog: 1, songLinks: 1 });
		expect(exportUserData("300").moderationLog).toEqual([]);
		expect(listensOf("300")).toEqual([]);
		expect(privacyReport("300").choices.usageHistory).toBe(true);
	});
});

describe("forgetPerson", () => {
	test("deletes their data and their settings", async () => {
		const { forgetPerson } = await import("../lib/privacy");
		const { userSetting } = await import("../lib/userSetting");
		setPrivacy("del-1", { listenHistory: true });
		recordListen("g1", ["del-1"], {
			title: "Song",
			url: "https://www.youtube.com/watch?v=aaaaaaaaaaa",
			channel: "Artist",
			durationSec: 200,
		});
		expect(listensOf("del-1").length).toBeGreaterThan(0);
		const deleted = forgetPerson("del-1");
		expect(deleted.listens).toBeGreaterThan(0);
		expect(listensOf("del-1")).toHaveLength(0);
		expect(userSetting("del-1")).toEqual({});
	});

	test("deletes the moderation log entries about them, like forget everything", async () => {
		const { forgetPerson } = await import("../lib/privacy");
		const { modLogOf } = await import("../lib/modLog");
		modLog("1000002", "skipped", { userId: "del-3" });
		flushModLog();
		expect(modLogOf("del-3")).toHaveLength(1);
		expect(forgetPerson("del-3").modLog).toBe(1);
		expect(modLogOf("del-3")).toHaveLength(0);
	});

	test("keeps what they turned off, so deleting never turns collection back on", async () => {
		const { forgetPerson } = await import("../lib/privacy");
		const { userSetting } = await import("../lib/userSetting");
		setPrivacy("del-2", { wakeClips: false, listenHistory: false, usageHistory: true });
		forgetPerson("del-2");
		expect(userSetting("del-2")).toEqual({ privacy: { wakeClips: false, listenHistory: false } });
		const { choices } = privacyReport("del-2");
		expect(choices.wakeClips).toBe(false);
		expect(choices.listenHistory).toBe(false);
		expect(everyoneRefusing("wakeClips")).toContain("del-2");
	});
});
