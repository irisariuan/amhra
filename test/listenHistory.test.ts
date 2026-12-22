import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	clearRadioPicks,
	flushHistory,
	forgetListens,
	guildHistory,
	historyFor,
	isRadioPick,
	listensOf,
	markRadioPick,
	MAX_EVENTS,
	recordListen,
	recordSkip,
	useHistoryFile,
} from "../lib/voice/listenHistory";
import { setUserSetting, useUserSettingFile } from "../lib/userSetting";

const dir = mkdtempSync(join(tmpdir(), "listen-"));
const file = join(dir, "history.json");
useHistoryFile(file);
// u1 and u2 turned listen history on, as it is by default.
useUserSettingFile(join(dir, "users.json"));
setUserSetting("u1", { privacy: { listenHistory: true } });
setUserSetting("u2", { privacy: { listenHistory: true } });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const url = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const track = (id: string, durationSec = 200) => ({ url: url(id), title: id, channel: "Band", durationSec });

describe("listen history", () => {
	test("a play goes to the guild and to everyone listening", () => {
		recordListen("g1", ["u1", "u2"], track("aaaaaaaaaaa"), 1_000);
		expect(guildHistory("g1").map((e) => e.id)).toEqual(["aaaaaaaaaaa"]);
		expect(historyFor("g2", ["u1"]).map((e) => e.id)).toEqual(["aaaaaaaaaaa"]);
	});

	test("a play found in both the guild's and a member's history counts once", () => {
		expect(historyFor("g1", ["u1", "u2"])).toHaveLength(1);
	});

	test("an early skip is marked, a late one is not", () => {
		recordListen("g1", ["u1"], track("bbbbbbbbbbb", 200), 10_000);
		expect(recordSkip("g1", 10_000 + 20_000)).toBe(true);
		recordListen("g1", ["u1"], track("ccccccccccc", 200), 50_000);
		expect(recordSkip("g1", 50_000 + 150_000)).toBe(false);
		const events = historyFor("g1", ["u1"]);
		expect(events.find((e) => e.id === "bbbbbbbbbbb")?.skipped).toBe(true);
		expect(events.find((e) => e.id === "ccccccccccc")?.skipped).toBeUndefined();
	});

	test("the radio's picks are marked as the radio's", () => {
		markRadioPick("g3", url("ddddddddddd"));
		expect(isRadioPick("g3", url("ddddddddddd"))).toBe(true);
		recordListen("g3", [], track("ddddddddddd"));
		expect(guildHistory("g3")[0]?.radio).toBe(true);
		expect(isRadioPick("g3", url("ddddddddddd"))).toBe(false);
	});

	test("each bot's radio picks are its own", () => {
		markRadioPick("g8", url("hhhhhhhhhhh"));
		markRadioPick("g8/helper", url("iiiiiiiiiii"));
		clearRadioPicks("g8");
		expect(isRadioPick("g8", url("hhhhhhhhhhh"))).toBe(false);
		expect(isRadioPick("g8/helper", url("iiiiiiiiiii"))).toBe(true);
		recordListen("g8", [], track("iiiiiiiiiii"), 1_000, "g8/helper");
		expect(guildHistory("g8").at(-1)?.radio).toBe(true);
	});

	test("kept to a limit, oldest dropped", () => {
		for (let i = 0; i < MAX_EVENTS + 5; i++) recordListen("g4", [], track("eeeeeeeeeee"), i);
		expect(guildHistory("g4")).toHaveLength(MAX_EVENTS);
		expect(guildHistory("g4")[0]?.at).toBe(5);
	});

	test("saved to its file and read back", () => {
		flushHistory();
		expect(existsSync(file)).toBe(true);
		expect(JSON.parse(readFileSync(file, "utf8")).guilds.g1).toHaveLength(3);
		useHistoryFile(file);
		expect(guildHistory("g1")).toHaveLength(3);
	});
	test("plays are kept under the name of everyone who did not turn it off", () => {
		setUserSetting("u9", { privacy: { listenHistory: false } });
		recordListen("g5", ["u1", "u8", "u9"], track("fffffffffff"), 2_000);
		expect(listensOf("u9")).toEqual([]);
		expect(listensOf("u1").map((e) => e.id)).toContain("fffffffffff");
		// u8 never chose: on by default.
		expect(listensOf("u8").map((e) => e.id)).toContain("fffffffffff");
		// The server's own list names nobody, and keeps it either way.
		expect(guildHistory("g5")).toHaveLength(1);
	});

	test("forgetting someone deletes their list and leaves the servers'", () => {
		recordListen("g6", ["u2"], track("ggggggggggg"), 3_000);
		expect(forgetListens("u2")).toBeGreaterThan(0);
		expect(listensOf("u2")).toEqual([]);
		expect(historyFor("g7", ["u2"])).toEqual([]);
		expect(guildHistory("g6")).toHaveLength(1);
	});
});
