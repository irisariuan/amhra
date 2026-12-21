import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GLOBAL_SERVER_ID } from "../lib/guildSetting";
import { addBan, editBan, levelBans, removeBan, songBanFor, useSongBanFile } from "../lib/songBan";
import {
	checkBanRequest,
	findBan,
	normalizeTitle,
	titleMatches,
	videoToLookUp,
	withBan,
	type SongBan,
} from "../lib/songBanPlan";
import { getYouTubeVideoId } from "../lib/youtube";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

const ban = (over: Partial<SongBan>): SongBan => ({
	id: "b",
	kind: "name",
	value: "x",
	until: null,
	by: "t",
	createdAt: NOW,
	...over,
});

describe("titleMatches", () => {
	test("plain text appears anywhere, any case", () => {
		expect(titleMatches("gonna give", "Rick Astley - Never GONNA Give You Up")).toBe(true);
		expect(titleMatches("gonna let", "Never Gonna Give You Up")).toBe(false);
	});
	test("* stands for anything, pieces in order", () => {
		expect(titleMatches("never*up", "Never Gonna Give You Up")).toBe(true);
		expect(titleMatches("up*never", "Never Gonna Give You Up")).toBe(false);
	});
	test("full-width and extra spaces are folded", () => {
		expect(normalizeTitle("ＡＢＣ  Song")).toBe("abc song");
		expect(titleMatches("abc song", "【MV】ＡＢＣ　Song")).toBe(true);
	});
	test("a pattern of only * matches nothing", () => {
		expect(titleMatches("**", "anything")).toBe(false);
	});
});

describe("findBan", () => {
	const video = ban({ id: "v", kind: "video", value: "dQw4w9WgXcQ" });
	const name = ban({ id: "n", value: "nightcore" });
	test("video bans go by id, name bans by title", () => {
		expect(findBan({ server: [video] }, { videoId: "dQw4w9WgXcQ" })?.ban.id).toBe("v");
		expect(findBan({ server: [video] }, { videoId: "other", title: "dQw4w9WgXcQ" })).toBeNull();
		expect(findBan({ global: [name] }, { title: "Song (Nightcore)" })).toEqual({ scope: "global", ban: name });
	});
	test("the server's own ban is named first", () => {
		const server = ban({ id: "s", value: "night" });
		expect(findBan({ server: [server], global: [name] }, { title: "nightcore" }, NOW)?.scope).toBe("server");
	});
	test("a ban that ran out stops nothing", () => {
		const timed = ban({ until: NOW - 1, value: "song" });
		expect(findBan({ server: [timed] }, { title: "song" }, NOW)).toBeNull();
		expect(findBan({ server: [{ ...timed, until: NOW + 1 }] }, { title: "song" }, NOW)).not.toBeNull();
	});
});

describe("checkBanRequest", () => {
	const check = (body: Record<string, unknown>) =>
		checkBanRequest({ kind: "name", value: "abc", until: null, reason: undefined, ...body }, getYouTubeVideoId, NOW);
	test("video bans take links and bare ids", () => {
		expect(check({ kind: "video", value: "https://youtu.be/dQw4w9WgXcQ" })).toMatchObject({ videoId: "dQw4w9WgXcQ" });
		expect(check({ kind: "video", value: "dQw4w9WgXcQ" })).toMatchObject({ videoId: "dQw4w9WgXcQ" });
		expect(check({ kind: "video", value: "not a link" })).toHaveProperty("error");
	});
	test("patterns too short to mean a song are refused", () => {
		expect(check({ value: "*a*" })).toHaveProperty("error");
		expect(check({ value: " * " })).toHaveProperty("error");
		expect(check({ value: "ab" })).toMatchObject({ pattern: "ab" });
	});
	test("until is in the future and not too far", () => {
		expect(check({ until: NOW - 1 })).toHaveProperty("error");
		expect(check({ until: NOW + 20 * 365 * 24 * HOUR })).toHaveProperty("error");
		expect(check({ until: "soon" })).toHaveProperty("error");
		expect(check({ until: NOW + HOUR })).toMatchObject({ until: NOW + HOUR });
	});
	test("kind must be known", () => {
		expect(check({ kind: "artist" })).toHaveProperty("error");
	});
});

describe("withBan", () => {
	test("the same pattern replaces the old ban, run-out ones drop", () => {
		const old = ban({ id: "a", value: "Nightcore" });
		const gone = ban({ id: "g", value: "zz", until: NOW - 1 });
		const next = withBan([old, gone], ban({ id: "b", value: "nightcore " }), NOW);
		expect(next?.map((b) => b.id)).toEqual(["b"]);
	});
});

describe("videoToLookUp", () => {
	const video = { kind: "video" as const, value: "dQw4w9WgXcQ" };
	test("a name ban's pattern is never looked up as a video", () => {
		expect(videoToLookUp({ kind: "name", value: "never gonna*up" }, "never gonna*up", getYouTubeVideoId)).toBeNull();
		expect(videoToLookUp({ kind: "name", value: "ab" }, "abcdefghijk", getYouTubeVideoId)).toBeNull();
	});
	test("a video ban kept on the same video is not looked up again", () => {
		expect(videoToLookUp(video, "dQw4w9WgXcQ", getYouTubeVideoId)).toBeNull();
		expect(videoToLookUp(video, "https://youtu.be/dQw4w9WgXcQ", getYouTubeVideoId)).toBeNull();
		expect(videoToLookUp(video, undefined, getYouTubeVideoId)).toBeNull();
	});
	test("a video ban moved to another video is looked up", () => {
		expect(videoToLookUp(video, " https://www.youtube.com/watch?v=9bZkp7q19f0 ", getYouTubeVideoId)).toBe("9bZkp7q19f0");
	});
	test("text that is no video, or no ban, is not looked up", () => {
		expect(videoToLookUp(video, "not a link", getYouTubeVideoId)).toBeNull();
		expect(videoToLookUp(undefined, "9bZkp7q19f0", getYouTubeVideoId)).toBeNull();
	});
});

describe("store", () => {
	const dir = mkdtempSync(join(tmpdir(), "songban-"));
	useSongBanFile(join(dir, "songBans.json"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	test("add, find, edit, lift", () => {
		const added = addBan("123", { kind: "name", pattern: "bad song", until: null }, { by: "me" }, NOW);
		expect(added).not.toBeNull();
		expect(songBanFor("123", { title: "A Bad Song!" }, NOW)?.scope).toBe("server");
		expect(songBanFor("456", { title: "A Bad Song!" }, NOW)).toBeNull();

		const edited = editBan("123", added!.id, { value: "worse", until: NOW + HOUR }, getYouTubeVideoId, { by: "you" }, NOW);
		expect(edited).toMatchObject({ value: "worse", until: NOW + HOUR, editedBy: "you", by: "me" });
		expect(songBanFor("123", { title: "bad song" }, NOW)).toBeNull();
		expect(songBanFor("123", { title: "worse" }, NOW + 2 * HOUR)).toBeNull();
		expect(editBan("123", added!.id, { value: "*" }, getYouTubeVideoId, { by: "you" }, NOW)).toHaveProperty("error");

		expect(removeBan("123", added!.id, NOW)).toBe(true);
		expect(removeBan("123", added!.id, NOW)).toBe(false);
		expect(levelBans("123", NOW)).toEqual([]);
	});

	test("a global ban reaches every server", () => {
		addBan(GLOBAL_SERVER_ID, { kind: "video", videoId: "dQw4w9WgXcQ", until: null }, { by: "admin" }, NOW);
		expect(songBanFor("999", { videoId: "dQw4w9WgXcQ" }, NOW)?.scope).toBe("global");
	});
});
