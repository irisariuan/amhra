import { describe, expect, test } from "bun:test";
import { makeEntry } from "../lib/log/entry";
import { lookAt, oldType, parseTopics, playerChanged, topicName } from "../lib/server/live";

const GUILD = "123456789012345678";

describe("parseTopics", () => {
	test("reads each kind once", () => {
		expect(parseTopics(`player:${GUILD},logs,status,logs`)).toEqual([
			{ kind: "player", guildId: GUILD },
			{ kind: "logs" },
			{ kind: "status" },
		]);
	});
	test("a helper's player is named after its server's", () => {
		expect(parseTopics(`player:${GUILD}.h1`)).toEqual([{ kind: "player", guildId: GUILD, helperId: "h1" }]);
		expect(topicName({ kind: "player", guildId: GUILD, helperId: "h1" })).toBe(`player:${GUILD}.h1`);
	});
	test("turns away what it does not know", () => {
		for (const bad of [undefined, "", "player:", "player:abc", `player:${GUILD}.`, `player:${GUILD}.a/b`, "settings", "logs,", ["logs"]]) expect(parseTopics(bad)).toBeNull();
		expect(parseTopics(Array.from({ length: 9 }, (_, i) => `player:${GUILD.slice(1)}${i}`).join(","))).toBeNull();
	});
});

describe("playerChanged", () => {
	const player = (over: object = {}, lane: object = {}) => ({
		volume: 1,
		queues: [{ id: "1", speed: 1, paused: false, playing: { title: "a", positionMs: 10_000 }, dueInMs: null, ...lane }],
		mix: { tracks: [] },
		...over,
	});
	const at = (positionMs: number) => ({ playing: { title: "a", positionMs } });
	const before = lookAt(player(), 0);

	test("a song playing on is no news", () => {
		expect(playerChanged(before, lookAt(player({}, at(15_000)), 5_000))).toBe(false);
	});
	test("a seek and a stall are", () => {
		expect(playerChanged(before, lookAt(player({}, at(60_000)), 500))).toBe(true);
		expect(playerChanged(before, lookAt(player({}, at(10_000)), 5_000))).toBe(true);
	});
	test("anything else that differs is", () => {
		expect(playerChanged(before, lookAt(player({ volume: 0.5 }, at(10_500)), 500))).toBe(true);
		expect(playerChanged(before, lookAt(null, 500))).toBe(true);
		expect(playerChanged(lookAt(null, 0), lookAt(null, 500))).toBe(false);
	});
	test("follows the speed, and stands still while paused", () => {
		const fast = { speed: 2 };
		expect(playerChanged(lookAt(player({}, fast), 0), lookAt(player({}, { ...fast, ...at(20_000) }), 5_000))).toBe(false);
		const held = { paused: true };
		expect(playerChanged(lookAt(player({}, held), 0), lookAt(player({}, held), 60_000))).toBe(false);
	});
	test("a wait running down is no news; one starting or moved is", () => {
		const due = (dueInMs: number | null) => ({ playing: null, dueInMs });
		const waiting = lookAt(player({}, due(5_000)), 0);
		expect(playerChanged(waiting, lookAt(player({}, due(3_000)), 2_000))).toBe(false);
		expect(playerChanged(waiting, lookAt(player({}, due(9_000)), 2_000))).toBe(true);
		expect(playerChanged(lookAt(player({}, due(null)), 0), lookAt(player({}, due(3_000)), 2_000))).toBe(true);
	});
});

test("older dashboards still get a type they know", () => {
	const type = (level: "info" | "warn" | "error", area: "player" | "dashboard") => oldType(makeEntry(1, 0, level, area, "x"));
	expect([type("info", "player"), type("info", "dashboard"), type("warn", "player")]).toEqual(["dcblog", "explog", "errwn"]);
	expect([type("error", "player"), type("error", "dashboard")]).toEqual(["error", "experr"]);
});
