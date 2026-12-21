import { describe, expect, test } from "bun:test";
import {
	adminFlagsOf,
	effectivePermission,
	hasAnyAdminFlag,
	hasPermission,
	Permission,
	withAdminFlags,
} from "../lib/db/permission";

/**
 * Web admin used to be one bit, and is now pieces. Accounts stored before the
 * pieces existed must keep exactly what they had, with no migration.
 */
describe("web admin flags", () => {
	const oldUser = { permission: 5 }; // User | HasSettings, as createWebAccount stores
	const oldAdmin = { permission: 7 }; // what tools/grantAdmin.ts stored

	test("an admin from before holds every piece", () => {
		for (const piece of [
			Permission.Admin,
			Permission.GlobalSettings,
			Permission.Servers,
			Permission.Logs,
			Permission.Operate,
			Permission.ManageAdmins,
			Permission.BotProfile,
			Permission.AiReview,
			Permission.Tickets,
		]) {
			expect(hasPermission(oldAdmin, piece)).toBe(true);
		}
		expect(adminFlagsOf(7)).toEqual(["globalSettings", "servers", "logs", "operate", "manageAdmins", "botProfile", "aiReview", "tickets"]);
	});

	test("a user from before holds none, and keeps their own settings", () => {
		expect(hasAnyAdminFlag(oldUser)).toBe(false);
		expect(hasPermission(oldUser, Permission.Logs)).toBe(false);
		expect(hasPermission(oldUser, Permission.HasSettings)).toBe(true);
		expect(effectivePermission(5)).toBe(5);
	});

	test("one piece gives that piece and nothing else", () => {
		const logsOnly = { permission: withAdminFlags(5, ["logs"]) };
		expect(hasPermission(logsOnly, Permission.Logs)).toBe(true);
		expect(hasPermission(logsOnly, Permission.Operate)).toBe(false);
		expect(hasPermission(logsOnly, Permission.Admin)).toBe(false);
		expect(hasAnyAdminFlag(logsOnly)).toBe(true);
		expect(hasPermission(logsOnly, Permission.HasSettings)).toBe(true);
	});

	test("every piece is stored as the old admin bit, and none as the old user", () => {
		expect(withAdminFlags(5, ["globalSettings", "servers", "logs", "operate", "manageAdmins", "botProfile", "aiReview", "tickets"])).toBe(7);
		expect(withAdminFlags(7, [])).toBe(5);
		expect(withAdminFlags(7, ["operate"])).toBe(5 | Permission.Operate);
	});

	test("a revoke (tools/grantAdmin.ts --revoke) clears pieces given one by one too", () => {
		expect(withAdminFlags(5 | Permission.Servers | Permission.ManageAdmins, [])).toBe(5);
	});
});
