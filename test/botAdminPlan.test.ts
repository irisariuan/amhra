import { describe, expect, test } from "bun:test";
import { BOT_ADMIN_DENIAL_LABEL, botAdminDenial } from "../lib/auth/botAdminPlan";
import { Permission } from "../lib/permission";

/**
 * /superreset and /restart reach every server the bot is in, so they must stay
 * closed to anyone who is not an Amhra admin, whatever their Discord roles.
 */
describe("botAdminDenial", () => {
	test("turns away a Discord user with no linked account", () => {
		expect(botAdminDenial(null)).toBe("not_linked");
	});

	test("turns away an ordinary account", () => {
		expect(botAdminDenial({ permission: Permission.User })).toBe("not_admin");
		expect(
			botAdminDenial({ permission: Permission.User | Permission.HasSettings }),
		).toBe("not_admin");
		expect(botAdminDenial({ permission: 0 })).toBe("not_admin");
	});

	test("lets an admin through", () => {
		expect(botAdminDenial({ permission: Permission.Admin })).toBeNull();
		expect(
			botAdminDenial({
				permission: Permission.User | Permission.Admin | Permission.HasSettings,
			}),
		).toBeNull();
	});

	test("every denial has a message in every language", async () => {
		const { readFileSync } = await import("node:fs");
		for (const lang of ["en", "ja", "ko", "zhTw"]) {
			const strings = JSON.parse(
				readFileSync(`${process.cwd()}/data/lang/${lang}.json`, "utf8"),
			);
			for (const label of Object.values(BOT_ADMIN_DENIAL_LABEL)) {
				expect(strings[label.toUpperCase()]).toBeString();
			}
		}
	});
});
