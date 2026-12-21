import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDeployState, writeDeployState } from "../lib/deploy";
import { cancelScheduled, describe as describeState, endNow } from "../lib/maintenanceHost";
import { type Window, stayOnline } from "../lib/maintenancePlan";

/** lib/maintenanceHost.ts: ending maintenance from the host when sign-in is down. */
describe("maintenance tool", () => {
	let dir: string;
	const before = process.env.AMHRA_DEPLOY_STATE;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "amhra-maint-"));
		process.env.AMHRA_DEPLOY_STATE = join(dir, "state.json");
	});
	afterEach(() => {
		if (before === undefined) delete process.env.AMHRA_DEPLOY_STATE;
		else process.env.AMHRA_DEPLOY_STATE = before;
		rmSync(dir, { recursive: true, force: true });
	});

	test("end clears the window and remembers its end", () => {
		const now = Date.parse("2026-12-21T10:00:00Z");
		const until = "2026-12-21T10:30:00.000Z";
		writeDeployState({ maintenanceUntil: until, applied: { sha: "abc", appliedAt: "x" } });
		expect(endNow(now)).toBe(Date.parse(until));
		const state = readDeployState();
		expect(state?.maintenanceUntil).toBeUndefined();
		expect(state?.maintenanceEndedEarly).toBe(until);
		expect(state?.applied?.sha).toBe("abc");
	});

	test("end does nothing when not offline or already over", () => {
		const now = Date.parse("2026-12-21T10:00:00Z");
		writeDeployState({});
		expect(endNow(now)).toBeNull();
		writeDeployState({ maintenanceUntil: "2026-12-21T09:00:00.000Z" });
		expect(endNow(now)).toBeNull();
		expect(readDeployState()?.maintenanceEndedEarly).toBeUndefined();
	});

	test("end leaves the state file alone when there is nothing to end", () => {
		expect(endNow(Date.parse("2026-12-21T10:00:00Z"))).toBeNull();
		expect(existsSync(process.env.AMHRA_DEPLOY_STATE ?? "")).toBe(false);
	});

	test("cancel drops only the scheduled one-off", () => {
		const now = Date.parse("2026-12-21T10:00:00Z");
		writeDeployState({
			maintenance: { start: "2026-12-22T00:00:00.000Z", minutes: 15 },
			maintenanceUntil: "2026-12-21T10:30:00.000Z",
		});
		expect(cancelScheduled(now)).toBe("scheduled");
		expect(readDeployState()?.maintenance).toBeUndefined();
		expect(readDeployState()?.maintenanceUntil).toBe("2026-12-21T10:30:00.000Z");
		expect(cancelScheduled(now)).toBeNull();
	});

	test("cancel says when the one-off window had already passed", () => {
		const now = Date.parse("2026-12-21T10:00:00Z");
		writeDeployState({ maintenance: { start: "2026-12-21T09:00:00.000Z", minutes: 15 } });
		expect(cancelScheduled(now)).toBe("over");
		expect(readDeployState()?.maintenance).toBeUndefined();
	});

	test("status says how to end and cancel", () => {
		const now = Date.parse("2026-12-21T10:00:00Z");
		const lines = describeState(
			{
				maintenanceUntil: "2026-12-21T10:30:00.000Z",
				maintenance: { start: "2026-12-22T00:00:00.000Z", minutes: 15, reason: "db" },
			},
			now,
		).join("\n");
		expect(lines).toContain("30 min left");
		expect(lines).toContain("maintenance.ts end");
		expect(lines).toContain("maintenance.ts cancel");
		expect(describeState(null, now).join("\n")).toContain("Not offline");
	});
});

/** lib/maintenancePlan.ts stayOnline: the bot at the start of a window, after an admin ended one early. */
describe("a window ended early from the host", () => {
	const at = (iso: string) => Date.parse(iso);
	const window = (start: string, end: string, kind: Window["kind"] = "repeating"): Window => ({
		start: at(start),
		end: at(end),
		kind,
		onlyWithUpdate: false,
		announceMs: 10 * 60_000,
	});
	// A repeating 03:00-04:00 window, ended at 03:10 with tools/maintenance.ts end.
	const ended = window("2026-12-21T03:00:00Z", "2026-12-21T04:00:00Z");
	const state = { maintenanceEndedEarly: new Date(ended.end).toISOString() };

	test("a bot restarted inside the ended window stays online", () => {
		expect(stayOnline(state, ended, at("2026-12-21T03:11:00Z"))).toBe("ended");
	});

	test("a new window scheduled before the old end still applies", () => {
		const once = window("2026-12-21T03:25:00Z", "2026-12-21T03:40:00Z", "once");
		expect(stayOnline(state, once, at("2026-12-21T03:25:00Z"))).toBeNull();
	});

	test("a bot restarted inside a window it already went offline for stays online", () => {
		const until = { maintenanceUntil: new Date(ended.end).toISOString() };
		expect(stayOnline(until, ended, at("2026-12-21T03:30:00Z"))).toBe("restarted");
		expect(stayOnline(null, ended, at("2026-12-21T03:00:00Z"))).toBeNull();
	});
});
