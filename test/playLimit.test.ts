import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GLOBAL_SERVER_ID } from "../lib/guildSetting";
import { Language } from "../lib/interaction";
import {
	addLimit,
	countPlay,
	editLimit,
	forgetAllPlays,
	levelLimits,
	limitHit,
	periodText,
	removeLimit,
	usePlayLimitFiles,
} from "../lib/playLimit";
import { bucketOf, checkLimitRequest, limitMatches, nextAllowedAt, type PlayLimit } from "../lib/playLimitPlan";
import { getYouTubeVideoId } from "../lib/youtube";

const H = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

const limit = (over: Partial<PlayLimit>): PlayLimit => ({
	id: "l",
	kind: "name",
	value: "song",
	max: 2,
	periodMs: H,
	countIn: "server",
	by: "t",
	createdAt: NOW,
	...over,
});

describe("plan", () => {
	test("matching by video, name, and topic once judged", () => {
		expect(limitMatches(limit({ kind: "video", value: "abcdefghijk" }), { videoId: "abcdefghijk" })).toBe(true);
		expect(limitMatches(limit({ value: "jingle*bells" }), { title: "Jingle Bells (Remix)" })).toBe(true);
		expect(limitMatches(limit({ kind: "topic", value: "christmas" }), { title: "x" })).toBeNull();
		expect(limitMatches(limit({ kind: "topic", value: "christmas" }), { title: "x" }, () => false)).toBe(false);
	});
	test("buckets per channel, server, or everywhere", () => {
		expect(bucketOf("1", limit({ countIn: "channel" }), "1", "9")).toBe("1|l|1/9");
		expect(bucketOf("1", limit({ countIn: "channel" }), "1", null)).toBeNull();
		expect(bucketOf("1", limit({ countIn: "server" }), "1", "9")).toBe("1|l|1");
		expect(bucketOf("*", limit({ countIn: "global" }), "1", "9")).toBe("*|l|*");
	});
	test("next play allowed when the oldest one in the period drops out", () => {
		const l = limit({ max: 2, periodMs: H });
		expect(nextAllowedAt([NOW - 10], l, NOW)).toBeNull();
		expect(nextAllowedAt([NOW - 30, NOW - 10], l, NOW)).toBe(NOW - 30 + H);
		expect(nextAllowedAt([NOW - 2 * H, NOW - 10], l, NOW)).toBeNull();
	});
	test("requests are checked", () => {
		const base = { kind: "name", value: "song", max: 3, periodMs: 24 * H, countIn: "server", reason: undefined };
		expect(checkLimitRequest(base, "server", getYouTubeVideoId)).toMatchObject({ max: 3 });
		expect(checkLimitRequest({ ...base, countIn: "global" }, "server", getYouTubeVideoId)).toHaveProperty("error");
		expect(checkLimitRequest({ ...base, countIn: "global" }, "global", getYouTubeVideoId)).toMatchObject({ countIn: "global" });
		expect(checkLimitRequest({ ...base, max: 0 }, "server", getYouTubeVideoId)).toHaveProperty("error");
		expect(checkLimitRequest({ ...base, periodMs: 1000 }, "server", getYouTubeVideoId)).toHaveProperty("error");
		expect(checkLimitRequest({ ...base, kind: "video", value: "https://youtu.be/dQw4w9WgXcQ" }, "server", getYouTubeVideoId)).toMatchObject({ value: "dQw4w9WgXcQ" });
	});
	test("periods read in their largest whole unit", () => {
		expect(periodText(3 * 24 * H, Language.English)).toBe("3 day(s)");
		expect(periodText(12 * H, Language.English)).toBe("12 hr");
		expect(periodText(90 * 60 * 1000, Language.English)).toBe("90 min");
	});
});

describe("counting", () => {
	const dir = mkdtempSync(join(tmpdir(), "playlimit-"));
	usePlayLimitFiles(join(dir, "limits.json"), join(dir, "log.json"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	beforeEach(() => forgetAllPlays());

	const song = { videoId: "abcdefghijk", title: "My Song" };
	const ch1 = { guildId: "1", channelId: "a" };
	const ch2 = { guildId: "1", channelId: "b" };

	test("a channel limit counts each channel on its own", () => {
		const added = addLimit("1", { kind: "name", value: "my song", max: 2, periodMs: H, countIn: "channel" }, { by: "me" }, NOW)!;
		countPlay(ch1, song, () => {}, NOW);
		expect(limitHit(ch1, song, NOW)).toBeNull();
		countPlay(ch1, song, () => {}, NOW + 1);
		expect(limitHit(ch1, song, NOW + 2)?.nextAt).toBe(NOW + H);
		expect(limitHit(ch2, song, NOW + 2)).toBeNull();
		expect(limitHit(ch1, song, NOW + H + 2)).toBeNull();
		removeLimit("1", added.id);
	});

	test("an every-server limit counts across servers", () => {
		const added = addLimit(GLOBAL_SERVER_ID, { kind: "video", value: "abcdefghijk", max: 1, periodMs: H, countIn: "global" }, { by: "admin" }, NOW)!;
		countPlay({ guildId: "7", channelId: "x" }, song, () => {}, NOW);
		expect(limitHit({ guildId: "8", channelId: "y" }, song, NOW + 1)?.level).toBe(GLOBAL_SERVER_ID);
		removeLimit(GLOBAL_SERVER_ID, added.id);
		expect(limitHit({ guildId: "8", channelId: "y" }, song, NOW + 1)).toBeNull();
	});

	test("changing what a limit counts starts it afresh", () => {
		const added = addLimit("1", { kind: "name", value: "my song", max: 1, periodMs: H, countIn: "server" }, { by: "me" }, NOW)!;
		countPlay(ch1, song, () => {}, NOW);
		expect(limitHit(ch1, song, NOW + 1)).not.toBeNull();
		editLimit("1", added.id, { kind: "name", value: "my song", max: 2, periodMs: H, countIn: "server" }, { by: "me" }, NOW);
		expect(limitHit(ch1, song, NOW + 1)).toBeNull();
		editLimit("1", added.id, { kind: "name", value: "my", max: 1, periodMs: H, countIn: "server" }, { by: "you" }, NOW);
		expect(limitHit(ch1, song, NOW + 1)).toBeNull();
		expect(levelLimits("1")[0]).toMatchObject({ editedBy: "you", by: "me" });
		removeLimit("1", added.id);
	});
});
