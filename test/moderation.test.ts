import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GLOBAL_SERVER_ID } from "../lib/guildSetting";
import { addBlock, levelBlocks, memberBlockFor, removeBlock, useMemberBlockFile } from "../lib/memberBlock";
import {
	capVolume,
	carryOwners,
	channelAllowed,
	checkBlockRequest,
	cooldownLeft,
	liveChannels,
	LOG_KEEP_MS,
	MAX_LOG_ENTRIES,
	planSkip,
	queueRoom,
	tooLong,
	withEntry,
	type LogEntry,
} from "../lib/moderationPlan";
import { flushModLog, forgetModLog, logLine, modLogOf, readModLog, useModLogDir, modLog } from "../lib/modLog";
import { lastAddedAt, noteAdded, waitingFor } from "../lib/moderation";
import { linkOwner, noteLinkOwner, useDashboardLinkFile } from "../lib/dashboardLinkOwner";
import { Language } from "../lib/interaction";
import type { CustomAudioPlayer } from "../lib/custom";
import {
	applyServerPatch,
	isDj,
	managesServer,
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

describe("deleted music channels", () => {
	test("channels gone are left out, and none left is everywhere", () => {
		const exists = (id: string) => id === "111";
		expect(liveChannels(["111", "222"], exists)).toEqual(["111"]);
		expect(liveChannels(["222"], exists)).toEqual([]);
		expect(channelAllowed(liveChannels(["222"], exists), "999")).toBe(true);
		// Without the server to hand, the list stands
		expect(liveChannels(["222"], null)).toEqual(["222"]);
		expect(liveChannels(undefined, exists)).toBeUndefined();
	});
});

describe("a reorder from the dashboard", () => {
	const before = [
		{ url: "https://y/a", repeating: false, by: "1" },
		{ url: "https://y/b", repeating: false, by: "2" },
		{ url: "https://y/a", repeating: false, by: "3" },
	];
	test("keeps who added each song, whatever was sent", () => {
		const sent = [
			{ url: "https://y/b", repeating: false },
			{ url: "https://y/a", repeating: false, by: "9" },
			{ url: "https://y/a", repeating: false },
		];
		expect(carryOwners(before, sent, true).map((item) => item.by)).toEqual(["2", "1", "3"]);
		const queue = carryOwners(before, sent, true) as unknown as CustomAudioPlayer["queue"];
		expect(waitingFor([{ queue } as CustomAudioPlayer], "1")).toBe(1);
	});
	test("songs not queued before are kept only where adding is not limited", () => {
		const sent = [{ url: "https://y/new", repeating: false, by: "1" }, { url: "https://y/b", repeating: false }];
		expect(carryOwners(before, sent, true)).toEqual([
			{ url: "https://y/new", repeating: false },
			{ url: "https://y/b", repeating: false, by: "2" },
		]);
		expect(carryOwners(before, sent, false)).toEqual([{ url: "https://y/b", repeating: false, by: "2" }]);
	});
});

describe("the wait between songs", () => {
	test("is marked before the search, and taken back when nothing was added", () => {
		const unmark = noteAdded("1000077", "200002", NOW);
		// A second /play sent at once already sees the mark, and waits
		expect(cooldownLeft(lastAddedAt("1000077", "200002"), 30, NOW + 1)).toBeGreaterThan(0);
		unmark();
		expect(lastAddedAt("1000077", "200002")).toBeUndefined();
		// Taking back an earlier mark leaves a later one standing
		const first = noteAdded("1000077", "200002", NOW);
		noteAdded("1000077", "200002", NOW + 9);
		first();
		expect(lastAddedAt("1000077", "200002")).toBe(NOW + 9);
	});
});

describe("dashboard links", () => {
	test("remember whom they were made for until they expire", () => {
		useDashboardLinkFile(join(dir, "links.json"));
		noteLinkOwner("acc1", "200002", NOW + HOUR, NOW);
		expect(linkOwner("acc1", NOW)).toBe("200002");
		expect(linkOwner("acc1", NOW + 2 * HOUR)).toBeNull();
		expect(linkOwner("other", NOW)).toBeNull();
		// Expired links are dropped as new ones are made
		noteLinkOwner("acc2", "300003", NOW + 3 * HOUR, NOW + 2 * HOUR);
		expect(linkOwner("acc1", NOW)).toBeNull();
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
	test("with others listening, the asker's own vote is never enough", () => {
		expect(planSkip({ ...base, listeners: 2, percent: 50 })).toEqual({ kind: "vote", needed: 2 });
		expect(planSkip({ ...base, listeners: 10, percent: 10 })).toEqual({ kind: "vote", needed: 2 });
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
	test("lines are in the server's language, and titles cannot break the link", () => {
		const line = logLine(
			{ id: "x", at: NOW, kind: "blocked", userId: "200002", account: "abcd1234", until: null, detail: "spam" },
			Language.Japanese,
		);
		expect(line).not.toContain("forever");
		expect(line).toContain("abcd1234");
		expect(line).toContain("spam");
		const banned = logLine(
			{ id: "y", at: NOW, kind: "song_banned", title: "a](https://evil) [b", url: "https://y/a", scope: "global" },
			Language.English,
		);
		expect(banned).toContain("[a\\](https://evil) \\[b](<https://y/a>)");
		expect(banned).not.toContain("global\n");
	});
	test("a member's entries are exported and forgotten in every server", () => {
		useModLogDir(join(dir, "modlog-privacy"));
		modLog("1000001", "skipped", { userId: "200002" });
		modLog("1000002", "stopped", { userId: "200002" });
		modLog("1000002", "stopped", { userId: "300003" });
		flushModLog();
		useModLogDir(join(dir, "modlog-privacy"));
		expect(modLogOf("200002").map((e) => e.guildId).sort()).toEqual(["1000001", "1000002"]);
		expect(forgetModLog("200002")).toBe(2);
		expect(modLogOf("200002")).toEqual([]);
		expect(readModLog("1000002").map((e) => e.userId)).toEqual(["300003"]);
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
	test("the DJ flag alone opens none of the server's settings", () => {
		expect(managesServer({ webAdmin: false, admin: false, flags: new Set(["dj"]) })).toBe(false);
		expect(managesServer({ webAdmin: false, admin: false, flags: new Set(["dj", "playback"]) })).toBe(true);
		expect(managesServer(admin)).toBe(true);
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
