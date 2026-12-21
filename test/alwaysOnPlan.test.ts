import { describe, expect, test } from "bun:test";
import {
	keepsSeat,
	planSeat,
	type RadioState,
	type SeatState,
	shouldStartRadio,
} from "../lib/voice/alwaysOnPlan";

/** 24/7 mode: staying, going back to its channel, and starting the radio. */

const seat = (over: Partial<SeatState> = {}): SeatState => ({
	on: true,
	channelId: "c1",
	seen: "c1",
	pending: false,
	connected: true,
	seatedIn: "c1",
	...over,
});

describe("keeping its seat", () => {
	test("in the 24/7 channel, or anywhere with none picked", () => {
		expect(keepsSeat(true, "c1", "c1")).toBe(true);
		expect(keepsSeat(true, null, "c9")).toBe(true);
	});
	test("not elsewhere, and not with the mode off", () => {
		expect(keepsSeat(true, "c1", "c2")).toBe(false);
		expect(keepsSeat(false, null, "c1")).toBe(false);
	});
});

describe("going to the 24/7 channel", () => {
	test("on start-up, or when the mode is switched on", () => {
		const plan = planSeat(seat({ seen: null, connected: false, seatedIn: null }));
		expect(plan).toEqual({ seen: "c1", pending: false, join: "c1", arm: true });
	});

	test("when the channel is changed, once the bot is free", () => {
		const busy = planSeat(seat({ channelId: "c2", seatedIn: "c1" }));
		expect(busy).toMatchObject({ join: null, pending: true, arm: true, seen: "c2" });
		const free = planSeat(seat({ channelId: "c2", seen: "c2", pending: true, connected: false, seatedIn: null }));
		expect(free).toMatchObject({ join: "c2", pending: false, arm: false });
	});

	test("not after someone sent it away", () => {
		expect(planSeat(seat({ connected: false, seatedIn: null })).join).toBeNull();
	});

	test("again when seated there with no connection behind it", () => {
		expect(planSeat(seat({ connected: false, seatedIn: "c1" })).join).toBe("c1");
	});

	test("with no channel picked, only to sit down properly where it is", () => {
		expect(planSeat(seat({ channelId: null, seen: "", connected: false, seatedIn: "c5" })).join).toBe("c5");
		expect(planSeat(seat({ channelId: null, seen: "", connected: false, seatedIn: null })).join).toBeNull();
	});

	test("never with the mode off, and forgets what it saw", () => {
		expect(planSeat(seat({ on: false, connected: false, pending: true }))).toEqual({
			seen: null,
			pending: false,
			join: null,
			arm: false,
		});
	});
});

describe("starting the radio by itself", () => {
	const radio = (over: Partial<RadioState> = {}): RadioState => ({
		active: false,
		scheduled: false,
		listeners: 2,
		radio: true,
		starting: false,
		retryAt: 0,
		now: 1000,
		...over,
	});

	test("when people listen and nothing plays", () => {
		expect(shouldStartRadio(radio())).toBe(true);
	});

	test("not for an empty or unknown room", () => {
		expect(shouldStartRadio(radio({ listeners: 0 }))).toBe(false);
		expect(shouldStartRadio(radio({ listeners: null }))).toBe(false);
	});

	test("not over something playing, paused or scheduled", () => {
		expect(shouldStartRadio(radio({ active: true }))).toBe(false);
		expect(shouldStartRadio(radio({ scheduled: true }))).toBe(false);
	});

	test("not when a member turned the radio off", () => {
		expect(shouldStartRadio(radio({ radio: false }))).toBe(false);
	});

	test("not twice at once, and not before a retry is due", () => {
		expect(shouldStartRadio(radio({ starting: true }))).toBe(false);
		expect(shouldStartRadio(radio({ retryAt: 5000 }))).toBe(false);
	});
});
