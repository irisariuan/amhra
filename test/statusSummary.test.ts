import { describe, expect, test } from "bun:test";
import { type ServerStatus, type StatusInput, summariseStatus } from "../lib/server/statusSummary";

/** The counts on the admin dashboard's overview. */

const now = Date.parse("2026-12-12T08:00:00Z");

function server(over: Partial<ServerStatus> = {}): ServerStatus {
	return {
		id: "1",
		name: "A",
		iconUrl: null,
		members: 10,
		voiceChannel: null,
		listeners: null,
		playing: false,
		paused: false,
		nowPlaying: null,
		nowPlayingUrl: null,
		queued: 0,
		queues: 0,
		scheduled: false,
		hold: null,
		onOldVoiceBuild: false,
		...over,
	};
}

function input(over: Partial<StatusInput> = {}): StatusInput {
	return {
		now,
		servers: [],
		deploy: null,
		supervised: true,
		autoUpgrade: true,
		hasUpdate: false,
		withoutRestart: false,
		nextWindow: null,
		repeating: undefined,
		trouble: { errors: 0, warnings: 0 },
		...over,
	};
}

describe("activity", () => {
	test("counts servers in voice, playing, and the people listening", () => {
		const s = summariseStatus(
			input({
				servers: [
					server({ id: "1", voiceChannel: "a", listeners: 3, playing: true, queued: 4, hold: "playing" }),
					server({ id: "2", voiceChannel: "b", listeners: 2, playing: true, paused: true, hold: "listening" }),
					server({ id: "3", scheduled: true, hold: "scheduled" }),
					server({ id: "4" }),
				],
			}),
		);
		expect(s.activity).toEqual({ servers: 4, inVoice: 2, playing: 1, listeners: 5, queued: 4, scheduled: 1 });
		expect(s.upgrade.holds).toEqual({ playing: 1, listening: 1, scheduled: 1 });
	});
});

describe("upgrade", () => {
	const pending = { sha: "abc", subject: "x", builtAt: "2026-12-12T07:00:00Z" };

	test("goes in by itself when auto-upgrade is on and no person is needed", () => {
		expect(summariseStatus(input({ deploy: { pending } })).upgrade.automatic).toBe(true);
		expect(summariseStatus(input({ deploy: { pending }, autoUpgrade: false })).upgrade.automatic).toBe(false);
		expect(
			summariseStatus(input({ deploy: { pending: { ...pending, manualReason: "schema" } } })).upgrade.automatic,
		).toBe(false);
		expect(summariseStatus(input()).upgrade.automatic).toBe(false);
	});

	test("a failed release is shown until a later one is applied", () => {
		const failed = { sha: "bad", failedAt: "2026-12-12T07:00:00Z", step: "apply" };
		const after = (appliedAt: string) =>
			summariseStatus(input({ deploy: { failed, applied: { sha: "abc", appliedAt } } })).upgrade.failed;
		expect(after("2026-12-12T06:00:00Z")).toEqual(failed);
		expect(after("2026-12-12T07:30:00Z")).toBeNull();
	});
});

describe("maintenance", () => {
	const window = { start: now + 60_000, end: now + 16 * 60_000, kind: "repeating" as const, onlyWithUpdate: true };

	test("says a repeating window with nothing to put in will be skipped", () => {
		expect(summariseStatus(input({ nextWindow: window })).maintenance.next?.willSkip).toBe(true);
		expect(summariseStatus(input({ nextWindow: window, hasUpdate: true })).maintenance.next?.willSkip).toBe(false);
	});

	test("shows offline-until only while it is still ahead", () => {
		const ahead = new Date(now + 60_000).toISOString();
		const past = new Date(now - 60_000).toISOString();
		expect(summariseStatus(input({ deploy: { maintenanceUntil: ahead } })).maintenance.offlineUntil).toBe(ahead);
		expect(summariseStatus(input({ deploy: { maintenanceUntil: past } })).maintenance.offlineUntil).toBeNull();
	});
});

describe("logs", () => {
	test("passes on the day's errors and warnings", () => {
		const s = summariseStatus(input({ trouble: { errors: 2, warnings: 1 } }));
		expect(s.logs).toEqual({ errors24h: 2, warnings24h: 1 });
	});
});

describe("whether the waiting update cuts anyone off", () => {
	const pending = { sha: "b", subject: "s", builtAt: "x" };
	test("only says it goes in without a restart when one waits and the bot can take it", () => {
		expect(summariseStatus(input({ deploy: { pending }, withoutRestart: true })).upgrade.withoutRestart).toBe(true);
		expect(summariseStatus(input({ deploy: { pending } })).upgrade.withoutRestart).toBe(false);
		expect(summariseStatus(input({ withoutRestart: true })).upgrade.withoutRestart).toBe(false);
	});
});
