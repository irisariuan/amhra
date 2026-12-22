import { describe, expect, test } from "bun:test";
import {
	HELPER_RETRY_MS,
	helperRetryMs,
	keepsSeat,
	planSeats,
	type RadioState,
	type SeatState,
	shouldQuietRadio,
	shouldStartRadio,
} from "../lib/voice/alwaysOnPlan";

/** 24/7 mode: staying, going back to its channels, and starting the radio. */

/** The main bot settled in its one 24/7 channel. */
const seat = (over: Partial<SeatState> = {}): SeatState => ({
	on: true,
	channels: ["c1"],
	seen: ["c1"],
	wanted: [],
	connected: true,
	connectedTo: "c1",
	seatedIn: "c1",
	strandedIn: null,
	helpersIn: [],
	helpersGoing: [],
	reachable: () => true,
	...over,
});
/** The main bot in no channel at all. */
const out = { connected: false, connectedTo: null, seatedIn: null };
/** Its connection gone, its seat still shown by Discord. */
const stale = { connected: false, connectedTo: null };

describe("keeping its seat", () => {
	test("in a 24/7 channel, or anywhere with none picked", () => {
		expect(keepsSeat(true, ["c1", "c2"], "c2")).toBe(true);
		expect(keepsSeat(true, [], "c9")).toBe(true);
	});
	test("not elsewhere, and not with the mode off", () => {
		expect(keepsSeat(true, ["c1"], "c2")).toBe(false);
		expect(keepsSeat(true, ["c1"], null)).toBe(false);
		expect(keepsSeat(false, [], "c1")).toBe(false);
	});
});

describe("the main bot going to a 24/7 channel", () => {
	test("on start-up, or when the mode is switched on", () => {
		expect(planSeats(seat({ ...out, seen: null }))).toEqual({
			seen: ["c1"],
			wanted: [],
			join: "c1",
			send: [],
			arm: ["c1"],
			armMain: true,
			strandedIn: null,
		});
	});

	test("when the channel is changed, once the bot is free", () => {
		const busy = planSeats(seat({ channels: ["c2"] }));
		expect(busy).toMatchObject({ join: null, wanted: ["c2"], arm: ["c2"], seen: ["c2"] });
		const free = planSeats(seat({ ...out, channels: ["c2"], seen: ["c2"], wanted: busy.wanted }));
		expect(free).toMatchObject({ join: "c2", wanted: [], arm: [] });
	});

	test("not after someone sent it away", () => {
		expect(planSeats(seat(out))).toMatchObject({ join: null, send: [] });
	});

	test("again when seated there with no connection behind it, on a second sweep", () => {
		const first = planSeats(seat(stale));
		expect(first).toMatchObject({ join: null, strandedIn: "c1" });
		const second = planSeats(seat({ ...stale, strandedIn: first.strandedIn }));
		expect(second).toMatchObject({ join: "c1", strandedIn: null });
	});

	test("not right after /leave, while Discord still shows the old seat", () => {
		// The connection is gone, the voice state update has not arrived yet
		const shown = planSeats(seat(stale));
		expect(shown.join).toBeNull();
		// It arrives before the next sweep: the bot stays out
		const gone = planSeats(seat({ ...out, strandedIn: shown.strandedIn }));
		expect(gone).toMatchObject({ join: null, strandedIn: null });
		// The same with no channel picked
		expect(planSeats(seat({ ...stale, channels: [], seen: [], seatedIn: "c5" })).join).toBeNull();
	});

	test("with no channel picked, only to sit down properly where it is", () => {
		const anywhere = { channels: [], seen: [] };
		expect(planSeats(seat({ ...stale, ...anywhere, seatedIn: "c5", strandedIn: "c5" })).join).toBe("c5");
		expect(planSeats(seat({ ...out, ...anywhere })).join).toBeNull();
	});

	test("never with the mode off, and forgets what it saw", () => {
		expect(planSeats(seat({ ...out, on: false, wanted: ["c1"] }))).toEqual({
			seen: null,
			wanted: [],
			join: null,
			send: [],
			arm: [],
			armMain: false,
			strandedIn: null,
		});
	});
});

describe("several 24/7 channels, a bot in each", () => {
	const three = { channels: ["c1", "c2", "c3"] };

	test("on start-up the main bot takes the first and helpers the rest", () => {
		const plan = planSeats(seat({ ...three, ...out, seen: null }));
		expect(plan).toMatchObject({ join: "c1", send: ["c2", "c3"] });
		// They stay wanted until a helper sits there
		expect(plan.wanted).toEqual(["c2", "c3"]);
	});

	test("after a restart the main bot takes the one it still sits in", () => {
		expect(planSeats(seat({ ...three, ...stale, seen: null, seatedIn: "c2" }))).toMatchObject({
			join: "c2",
			send: ["c1", "c3"],
		});
	});

	test("a channel with a bot in it, or on its way, gets no second one", () => {
		const plan = planSeats(seat({ ...three, seen: ["c1", "c2", "c3"], wanted: ["c1", "c2", "c3"], helpersIn: ["c2"] }));
		expect(plan).toMatchObject({ join: null, send: ["c3"] });
	});

	test("the main bot busy elsewhere leaves them all to helpers", () => {
		const busy = { connectedTo: "x", seatedIn: "x", seen: null };
		expect(planSeats(seat({ ...three, ...busy }))).toMatchObject({ join: null, send: ["c1", "c2", "c3"] });
	});

	test("one the main bot may not join goes to a helper", () => {
		const plan = planSeats(seat({ ...three, ...out, seen: null, reachable: (id) => id !== "c1" }));
		expect(plan).toMatchObject({ join: "c2", send: ["c1", "c3"] });
	});

	test("adding a channel fills only that one: a bot sent away from another stays away", () => {
		const plan = planSeats(seat({ ...three, seen: ["c1", "c2"] }));
		expect(plan).toMatchObject({ send: ["c3"], arm: ["c3"], armMain: false });
	});

	test("one taken off the list is no longer waited for", () => {
		expect(planSeats(seat({ wanted: ["c2"] })).wanted).toEqual([]);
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

describe("stopping the radio in an empty 24/7 channel", () => {
	test("while the radio plays with only its own picks waiting", () => {
		expect(shouldQuietRadio({ radio: true, playing: true, onlyRadioQueued: true })).toBe(true);
	});

	test("not over a song a person queued, or with the radio off", () => {
		expect(shouldQuietRadio({ radio: true, playing: true, onlyRadioQueued: false })).toBe(false);
		expect(shouldQuietRadio({ radio: false, playing: true, onlyRadioQueued: true })).toBe(false);
	});

	test("not when nothing plays (already stopped, or paused)", () => {
		expect(shouldQuietRadio({ radio: true, playing: false, onlyRadioQueued: true })).toBe(false);
	});
});

test("a helper that keeps failing is sent at once, then less and less often", () => {
	expect([1, 2, 3, 4, 5, 20].map(helperRetryMs)).toEqual([0, 60_000, 120_000, 240_000, HELPER_RETRY_MS, HELPER_RETRY_MS]);
});
