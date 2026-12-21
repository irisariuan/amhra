import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GLOBAL_SERVER_ID } from "../lib/guildSetting";
import { addBlock, levelBlocks, memberBlockFor, removeBlock, useMemberBlockFile } from "../lib/memberBlock";
import {
	capVolume,
	channelAllowed,
	checkBlockRequest,
	cooldownLeft,
	LOG_KEEP_MS,
	MAX_LOG_ENTRIES,
	planSkip,
	queueRoom,
	tooLong,
	withEntry,
	type LogEntry,
} from "../lib/moderationPlan";
import { flushModLog, readModLog, useModLogDir, modLog } from "../lib/modLog";
import {
	applyServerPatch,
	isDj,
	NO_FLAGS,
	parseServerValue,
	ROLE_FLAGS,
	type ServerActor,
} from "../lib/serverSettingPlan";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const dir = mkdtempSync(join(tmpdir(), "amhra-mod-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("queue limit, length, cooldown, volume", () => {
	test("room left under a limit; none set is no limit", () => {
		expect(queueRoom(2, 5)).toBe(3);
		expect(queueRoom(7, 5)).toBe(0);
		expect(queueRoom(100, 0)).toBe(Infinity);
		expect(queueRoom(100, undefined)).toBe(Infinity);
	});
	test("too long only past the limit, unknown lengths pass", () => {
		expect(tooLong(601, 10)).toBe(true);
		expect(tooLong(600, 10)).toBe(false);
		expect(tooLong(null, 10)).toBe(false);
		expect(tooLong(0, 10)).toBe(false);
		expect(tooLong(99999, 0)).toBe(false);
	});
	test("cooldown counts down from the last add", () => {
		expect(cooldownLeft(undefined, 30, NOW)).toBe(0);
		expect(cooldownLeft(NOW - 10_000, 30, NOW)).toBe(20_000);
		expect(cooldownLeft(NOW - 40_000, 30, NOW)).toBe(0);
		expect(cooldownLeft(NOW, 0, NOW)).toBe(0);
	});
	test("volume is held under the cap", () => {
		expect(capVolume(300, 150)).toBe(150);
		expect(capVolume(80, 150)).toBe(80);
		expect(capVolume(300, undefined)).toBe(300);
	});
});

describe("music channels", () => {
	test("no channels chosen is every channel", () => {
		expect(channelAllowed(undefined, "1")).toBe(true);
		expect(channelAllowed([], "1")).toBe(true);
	});
	test("a chosen channel, or a thread in one", () => {
		expect(channelAllowed(["111"], "111")).toBe(true);
		expect(channelAllowed(["111"], "222")).toBe(false);
		expect(channelAllowed(["111"], "333", "111")).toBe(true);
	});
});

describe("planSkip", () => {
	const base = { dj: false, force: false, djOnly: false, listeners: 4, percent: 50 };
	test("a DJ, or someone alone, skips at once", () => {
		expect(planSkip({ ...base, dj: true, djOnly: true })).toEqual({ kind: "skip" });
		expect(planSkip({ ...base, listeners: 1, djOnly: true })).toEqual({ kind: "skip" });
	});
	test("others vote for the set share", () => {
		expect(planSkip(base)).toEqual({ kind: "vote", needed: 2 });
		expect(planSkip({ ...base, listeners: 5, percent: 60 })).toEqual({ kind: "vote", needed: 3 });
	});
	test("one vote needed is the asker's own", () => {
		expect(planSkip({ ...base, listeners: 2, percent: 50 })).toEqual({ kind: "skip" });
	});
	test("force works unless skipping is kept to DJs", () => {
		expect(planSkip({ ...base, force: true })).toEqual({ kind: "skip" });
		expect(planSkip({ ...base, force: true, djOnly: true })).toEqual({ kind: "vote", needed: 2 });
	});
	test("0% skips at once, unless DJ only, which refuses", () => {
		expect(planSkip({ ...base, percent: 0 })).toEqual({ kind: "skip" });
		expect(planSkip({ ...base, percent: 0, djOnly: true })).toEqual({ kind: "refuse" });
	});
});

describe("blocks", () => {
	test("a request needs a user id and a future end or none", () => {
		expect(checkBlockRequest({ userId: "123456" }, NOW)).toEqual({ userId: "123456", until: null });
		expect(checkBlockRequest({ userId: "x" }, NOW)).toEqual({ error: "bad-user" });
		expect(checkBlockRequest({ userId: "123456", until: NOW - 1 }, NOW)).toEqual({ error: "past" });
		expect(checkBlockRequest({ userId: "123456", until: "soon" }, NOW)).toEqual({ error: "bad-until" });
		expect(checkBlockRequest({ userId: "123456", until: NOW + HOUR, reason: " spam " }, NOW)).toEqual({
			userId: "123456",
			until: NOW + HOUR,
			reason: "spam",
		});
	});
	test("stored per server and for all; the server's own is found first; ended ones lapse", () => {
		useMemberBlockFile(join(dir, "blocks.json"));
		const a = addBlock("1000001", { userId: "200002", until: NOW + HOUR }, { by: "t" }, NOW)!;
		addBlock(GLOBAL_SERVER_ID, { userId: "200002", until: null }, { by: "t" }, NOW);
		expect(memberBlockFor("1000001", "200002", NOW)?.scope).toBe("server");
		expect(memberBlockFor("1000009", "200002", NOW)?.scope).toBe("global");
		expect(memberBlockFor("1000009", "300003", NOW)).toBeNull();
		expect(levelBlocks("1000001", NOW + 2 * HOUR)).toEqual([]);
		// Blocking again replaces the old block
		addBlock("1000001", { userId: "200002", until: null }, { by: "t" }, NOW);
		expect(levelBlocks("1000001", NOW)).toHaveLength(1);
		expect(removeBlock("1000001", a.id, NOW)).toBeNull();
		const current = levelBlocks("1000001", NOW)[0];
		expect(removeBlock("1000001", current.id, NOW)?.userId).toBe("200002");
		expect(levelBlocks("1000001", NOW)).toEqual([]);
	});
});

describe("moderation log", () => {
	const entry = (at: number): LogEntry => ({ id: String(at), at, kind: "skipped" });
	test("old and extra entries are dropped", () => {
		expect(withEntry([entry(NOW - LOG_KEEP_MS - 1)], entry(NOW), NOW).map((e) => e.at)).toEqual([NOW]);
		const full = Array.from({ length: MAX_LOG_ENTRIES }, (_, i) => entry(NOW - i - 1)).toReversed();
		const next = withEntry(full, entry(NOW), NOW);
		expect(next).toHaveLength(MAX_LOG_ENTRIES);
		expect(next.at(-1)?.at).toBe(NOW);
	});
	test("kept per server, newest first, and written to disk", () => {
		useModLogDir(join(dir, "modlog"));
		modLog("1000001", "blocked", { userId: "200002" });
		modLog("1000001", "unblocked", { userId: "200002" });
		modLog("not a guild", "skipped");
		flushModLog();
		useModLogDir(join(dir, "modlog"));
		expect(readModLog("1000001").map((e) => e.kind)).toEqual(["unblocked", "blocked"]);
		expect(readModLog("../etc")).toEqual([]);
	});
});

describe("moderation settings", () => {
	const admin: ServerActor = { webAdmin: false, admin: true, flags: NO_FLAGS };
	const web: ServerActor = { webAdmin: true, admin: false, flags: NO_FLAGS };
	test("dj and moderation are role flags; both make a DJ", () => {
		expect(ROLE_FLAGS).toContain("dj");
		expect(ROLE_FLAGS).toContain("moderation");
		expect(isDj({ webAdmin: false, admin: false, flags: new Set(["dj"]) })).toBe(true);
		expect(isDj({ webAdmin: false, admin: false, flags: new Set(["moderation"]) })).toBe(true);
		expect(isDj({ webAdmin: false, admin: false, flags: new Set(["playback"]) })).toBe(false);
	});
	test("channels take Discord ids only", () => {
		expect(parseServerValue("musicChannels", ["123456", "123456"])).toEqual(["123456"]);
		expect(parseServerValue("musicChannels", ["abc"])).toBeUndefined();
		expect(parseServerValue("modLogChannel", "123456")).toBe("123456");
		expect(parseServerValue("modLogChannel", 5)).toBeUndefined();
	});
	test("channel settings belong to one server", () => {
		const global = applyServerPatch({}, { values: { musicChannels: ["123456"] } }, web, "global", {});
		expect("error" in global).toBe(true);
		const ok = applyServerPatch({}, { values: { queueLimit: 3, djOnly: true } }, web, "global", {});
		expect("next" in ok && ok.next.queueLimit).toBe(3);
		const server = applyServerPatch({}, { values: { musicChannels: ["123456"] } }, admin, "server", {});
		expect("next" in server && server.next.musicChannels).toEqual(["123456"]);
	});
	test("only the moderation chunk changes moderation settings", () => {
		const playback: ServerActor = { webAdmin: false, admin: false, flags: new Set(["playback"]) };
		const mod: ServerActor = { webAdmin: false, admin: false, flags: new Set(["moderation"]) };
		expect("error" in applyServerPatch({}, { values: { djOnly: true } }, playback, "server", {})).toBe(true);
		expect("next" in applyServerPatch({}, { values: { djOnly: true } }, mod, "server", {})).toBe(true);
	});
});
