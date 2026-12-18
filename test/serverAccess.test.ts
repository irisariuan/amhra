import { describe, expect, mock, test } from "bun:test";
import * as permission from "../lib/db/permission";

// The database is never reached here: importing lib/serverAccess pulls in
// the Discord account lookup and the account store, so both are stubbed.
mock.module("../lib/auth/discord", () => ({
	getLinkedDiscordId: async () => null,
}));
mock.module("../lib/db/account", () => permission);
const { withTimeout } = await import("../lib/serverAccess");

describe("withTimeout", () => {
	test("gives the value when it comes in time", async () => {
		expect(await withTimeout(Promise.resolve(7), 50)).toBe(7);
	});
	test("gives null when the lookup is slow", async () => {
		const slow = new Promise<number>((resolve) => setTimeout(() => resolve(7), 200));
		expect(await withTimeout(slow, 10)).toBeNull();
	});
});
