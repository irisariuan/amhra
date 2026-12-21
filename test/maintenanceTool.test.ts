import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDeployState, writeDeployState } from "../lib/deploy";
import { cancelScheduled, describe as describeState, endNow } from "../lib/maintenanceHost";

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

	test("cancel drops only the scheduled one-off", () => {
		writeDeployState({
			maintenance: { start: "2026-12-22T00:00:00.000Z", minutes: 15 },
			maintenanceUntil: "2026-12-21T10:30:00.000Z",
		});
		expect(cancelScheduled()).toBe(true);
		expect(readDeployState()?.maintenance).toBeUndefined();
		expect(readDeployState()?.maintenanceUntil).toBe("2026-12-21T10:30:00.000Z");
		expect(cancelScheduled()).toBe(false);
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
