import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	flushHistory,
	guildHistory,
	historyFor,
	isRadioPick,
	markRadioPick,
	MAX_EVENTS,
	recordListen,
	recordSkip,
	useHistoryFile,
} from "../lib/voice/listenHistory";

const dir = mkdtempSync(join(tmpdir(), "listen-"));
const file = join(dir, "history.json");
useHistoryFile(file);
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
});
