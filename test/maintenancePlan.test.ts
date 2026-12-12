import { describe, expect, test } from "bun:test";
import {
	type Window,
	nextRepeating,
	nextWindow,
	parseTime,
	planMaintenance,
	zoneOffsetMinutes,
} from "../lib/maintenancePlan";

/** When the bot goes offline on purpose to update, and when it says so first. */

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

describe("the time a window is written in", () => {
	test("reads HH:MM and refuses anything else", () => {
		expect(parseTime("04:30")).toEqual({ hour: 4, minute: 30 });
		expect(parseTime("4:05")).toEqual({ hour: 4, minute: 5 });
		expect(parseTime("24:00")).toBeNull();
		expect(parseTime("4pm")).toBeNull();
	});
	test("knows a zone's offset, summer time included", () => {
		expect(zoneOffsetMinutes("Asia/Hong_Kong", at("2026-12-11T00:00:00Z"))).toBe(480);
		expect(zoneOffsetMinutes("Europe/London", at("2026-07-01T12:00:00Z"))).toBe(60);
		expect(zoneOffsetMinutes("Europe/London", at("2026-12-01T12:00:00Z"))).toBe(0);
	});
});

describe("a repeating window", () => {
	test("every day at 04:00 Hong Kong time is 20:00 UTC the day before", () => {
		const start = nextRepeating({ time: "04:00", timezone: "Asia/Hong_Kong", minutes: 15 }, at("2026-12-11T19:00:00Z"));
		expect(iso(start)).toBe("2026-12-11T20:00:00.000Z");
	});
	test("once today's has passed, it is tomorrow's", () => {
		const start = nextRepeating({ time: "04:00", timezone: "Asia/Hong_Kong", minutes: 15 }, at("2026-12-11T20:30:00Z"));
		expect(iso(start)).toBe("2026-12-12T20:00:00.000Z");
	});
	test("one under way is still the current one", () => {
		const start = nextRepeating({ time: "04:00", timezone: "Asia/Hong_Kong", minutes: 15 }, at("2026-12-11T20:10:00Z"));
		expect(iso(start)).toBe("2026-12-11T20:00:00.000Z");
	});
	test("only on the days it is set for", () => {
		// 2026-12-11 is a Friday; Sundays only.
		const start = nextRepeating({ time: "03:00", days: [0], minutes: 30 }, at("2026-12-11T12:00:00Z"));
		expect(iso(start)).toBe("2026-12-13T03:00:00.000Z");
	});
	test("follows summer time", () => {
		const start = nextRepeating({ time: "03:00", timezone: "Europe/London", minutes: 30 }, at("2026-07-01T00:00:00Z"));
		expect(iso(start)).toBe("2026-07-01T02:00:00.000Z");
	});
	test("a bad time or length means no window", () => {
		expect(nextRepeating({ time: "nope", minutes: 10 }, 0)).toBeNull();
		expect(nextRepeating({ time: "03:00", minutes: 0 }, 0)).toBeNull();
	});
});

describe("choosing the next window", () => {
	const repeating = { time: "04:00", timezone: "Asia/Hong_Kong", minutes: 15 };
	test("a one-off before the repeating one comes first", () => {
		const w = nextWindow({ start: "2026-12-11T19:30:00Z", minutes: 5 }, repeating, at("2026-12-11T19:00:00Z"));
		expect(w?.kind).toBe("once");
		expect(w?.onlyWithUpdate).toBe(false);
	});
	test("a one-off that is over is ignored", () => {
		const w = nextWindow({ start: "2026-12-11T10:00:00Z", minutes: 5 }, repeating, at("2026-12-11T19:00:00Z"));
		expect(w?.kind).toBe("repeating");
		expect(w?.onlyWithUpdate).toBe(true);
	});
	test("none configured, none found", () => {
		expect(nextWindow(undefined, undefined, 0)).toBeNull();
	});
	test("a skipped repeating window does not hide a one-off inside it", () => {
		const daily = { time: "03:00", minutes: 15 };
		const oneOff = { start: "2026-12-11T03:05:00Z", minutes: 10 };
		const skipped = new Set([at("2026-12-11T03:00:00Z")]);
		const w = nextWindow(oneOff, daily, at("2026-12-11T03:01:00Z"), skipped);
		expect(w?.kind).toBe("once");
		expect(planMaintenance(w, at("2026-12-11T03:05:00Z"), false, new Set(), skipped)).toEqual({ action: "begin", window: w });
	});
	test("a repeating window with nothing to put in does not hide a one-off before it starts", () => {
		const daily = { time: "03:00", minutes: 15 };
		const oneOff = { start: "2026-12-11T03:05:00Z", minutes: 10 };
		const w = nextWindow(oneOff, daily, at("2026-12-11T02:56:00Z"), new Set(), false);
		expect(w?.kind).toBe("once");
		expect(planMaintenance(w, at("2026-12-11T02:56:00Z"), false, new Set(), new Set())).toEqual({ action: "announce", window: w });
	});
});

describe("what to do as a window comes", () => {
	const window: Window = { start: 1_000_000, end: 1_900_000, kind: "once", onlyWithUpdate: false, announceMs: 600_000 };
	const none = new Set<number>();
	test("nothing while it is far off", () => {
		expect(planMaintenance(window, 300_000, true, none, none)).toEqual({ action: "none" });
	});
	test("announce once it is near, and only once", () => {
		expect(planMaintenance(window, 400_000, true, none, none)).toEqual({ action: "announce", window });
		expect(planMaintenance(window, 500_000, true, new Set([1_000_000]), none)).toEqual({ action: "none" });
	});
	test("go offline at the start", () => {
		expect(planMaintenance(window, 1_000_000, false, none, none)).toEqual({ action: "begin", window });
	});
	test("a repeating window with nothing new is skipped, and never announced", () => {
		const quiet = { ...window, onlyWithUpdate: true };
		expect(planMaintenance(quiet, 500_000, false, none, none)).toEqual({ action: "none" });
		expect(planMaintenance(quiet, 1_000_000, false, none, none)).toEqual({ action: "skip", window: quiet });
		expect(planMaintenance(quiet, 1_000_000, true, none, none)).toEqual({ action: "begin", window: quiet });
	});
	test("a window already acted on does nothing more", () => {
		expect(planMaintenance(window, 1_100_000, true, none, new Set([1_000_000]))).toEqual({ action: "none" });
	});
});
