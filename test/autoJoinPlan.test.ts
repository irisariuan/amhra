import { describe, expect, test } from "bun:test";
import { type FollowState, planFollow } from "../lib/voice/autoJoinPlan";

/** Someone joins c2 while the main bot is in c1 and one helper is free. */
const state = (over: Partial<FollowState> = {}): FollowState => ({
	channelId: "c2",
	mainIn: ["c1"],
	helpersIn: [],
	helpersGoing: [],
	freeHelpers: 1,
	awaiting: [],
	...over,
});

describe("which bot follows someone into voice", () => {
	test("the main bot when it is free, even with helpers free", () => {
		expect(planFollow(state({ mainIn: [] }))).toBe("main");
		expect(planFollow(state({ mainIn: [], freeHelpers: 0 }))).toBe("main");
	});

	test("a free helper when the main bot is in another channel", () => {
		expect(planFollow(state())).toBe("helper");
	});

	test("nobody when every helper is taken", () => {
		expect(planFollow(state({ freeHelpers: 0, helpersIn: ["c3"] }))).toBeNull();
	});

	test("nobody when a bot is there or on its way", () => {
		expect(planFollow(state({ mainIn: ["c2"] }))).toBeNull();
		// Moving: its connection and its seat name different channels
		expect(planFollow(state({ mainIn: ["c1", "c2"] }))).toBeNull();
		expect(planFollow(state({ helpersIn: ["c2"] }))).toBeNull();
		expect(planFollow(state({ helpersGoing: ["c2"] }))).toBeNull();
		expect(planFollow(state({ mainIn: [], helpersGoing: ["c2"] }))).toBeNull();
	});

	test("helpers are kept for 24/7 channels still waiting for one", () => {
		expect(planFollow(state({ awaiting: ["c3"] }))).toBeNull();
		expect(planFollow(state({ awaiting: ["c3"], freeHelpers: 2 }))).toBe("helper");
		// The channel joined is the one waiting
		expect(planFollow(state({ awaiting: ["c2"] }))).toBe("helper");
	});

	test("a helper on its way elsewhere is counted once, before and after its seat shows", () => {
		expect(planFollow(state({ helpersGoing: ["c3"] }))).toBeNull();
		expect(planFollow(state({ helpersGoing: ["c3"], freeHelpers: 2 }))).toBe("helper");
		expect(planFollow(state({ helpersGoing: ["c3"], helpersIn: ["c3"] }))).toBe("helper");
		expect(planFollow(state({ helpersGoing: ["c3"], awaiting: ["c3"], freeHelpers: 2 }))).toBe("helper");
	});
});
