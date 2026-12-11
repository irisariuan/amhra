import { describe, expect, test } from "bun:test";
import type { PendingRelease } from "../lib/deploy";
import {
	type GuildActivity,
	type UpgradeInput,
	holdFor,
	planUpgrade,
} from "../lib/upgradePlan";

/**
 * When the bot restarts itself into a new release. Written as the situations
 * a server can be in, since each one is a person who would or would not notice.
 */

const release: PendingRelease = {
	sha: "b".repeat(40),
	subject: "Fix the thing",
	builtAt: "2026-12-11T00:00:00.000Z",
};

function guild(over: Partial<GuildActivity> = {}): GuildActivity {
	return { guildId: "1", busy: false, listeners: null, scheduled: false, ...over };
}

function input(over: Partial<UpgradeInput> = {}): UpgradeInput {
	return {
		enabled: true,
		pending: release,
		runningSha: "a".repeat(40),
		guilds: [],
		quietSince: null,
		now: 1_000_000,
		settleMs: 60_000,
		...over,
	};
}

describe("what holds an upgrade in one server", () => {
	test("a song playing", () => {
		expect(holdFor(guild({ busy: true, listeners: 0 }))).toBe("playing");
	});
	test("a song playing where the listeners cannot be read", () => {
		expect(holdFor(guild({ busy: true, listeners: null }))).toBe("playing");
	});
	test("people in the channel with the bot, even with nothing playing", () => {
		expect(holdFor(guild({ listeners: 2 }))).toBe("listening");
	});
	test("a song scheduled for later", () => {
		expect(holdFor(guild({ scheduled: true }))).toBe("scheduled");
	});
	test("not the bot sitting alone in a channel", () => {
		expect(holdFor(guild({ listeners: 0 }))).toBeNull();
	});
	test("not a server the bot is not in voice in", () => {
		expect(holdFor(guild())).toBeNull();
	});
});

describe("deciding to upgrade", () => {
	test("does nothing when turned off", () => {
		expect(planUpgrade(input({ enabled: false }))).toEqual({ action: "none", reason: "disabled" });
	});

	test("does nothing with no release staged", () => {
		expect(planUpgrade(input({ pending: null }))).toEqual({ action: "none", reason: "nothing-pending" });
	});

	test("leaves a release that needs an admin to /restart", () => {
		expect(
			planUpgrade(input({ pending: { ...release, manualReason: "schema" } })),
		).toEqual({ action: "none", reason: "needs-admin" });
	});

	test("does not restart into the version already running", () => {
		expect(planUpgrade(input({ runningSha: release.sha }))).toEqual({
			action: "none",
			reason: "already-running",
		});
	});

	test("waits for every server that is busy, and says which", () => {
		const plan = planUpgrade(
			input({
				guilds: [
					guild({ guildId: "a", busy: true }),
					guild({ guildId: "b" }),
					guild({ guildId: "c", listeners: 3 }),
				],
				quietSince: 900_000,
			}),
		);
		expect(plan).toEqual({
			action: "wait",
			quietSince: null,
			holds: [
				{ guildId: "a", reason: "playing" },
				{ guildId: "c", reason: "listening" },
			],
		});
	});

	test("starts the quiet clock the first time every server is quiet", () => {
		expect(planUpgrade(input({ guilds: [guild()] }))).toEqual({
			action: "wait",
			quietSince: 1_000_000,
			holds: [],
		});
	});

	test("keeps waiting until the quiet has lasted", () => {
		expect(planUpgrade(input({ quietSince: 1_000_000 - 59_999 }))).toMatchObject({
			action: "wait",
		});
	});

	test("upgrades once every server has been quiet long enough", () => {
		expect(planUpgrade(input({ quietSince: 1_000_000 - 60_000 }))).toEqual({
			action: "apply",
			release,
		});
	});

	test("a song queued while settling starts the clock over", () => {
		const plan = planUpgrade(
			input({ guilds: [guild({ busy: true })], quietSince: 1_000_000 - 50_000 }),
		);
		expect(plan).toMatchObject({ action: "wait", quietSince: null });
	});

	test("upgrades when nothing is known to be running yet", () => {
		expect(planUpgrade(input({ runningSha: null, quietSince: 0 }))).toMatchObject({
			action: "apply",
		});
	});
});
