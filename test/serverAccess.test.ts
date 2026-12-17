import { describe, expect, mock, test } from "bun:test";
import type { GuildMember } from "discord.js";
import * as permission from "../lib/db/permission";

// The database is never reached here: the account lookup is stubbed to hang,
// as it does when Postgres is slow but not down.
mock.module("../lib/auth/discord", () => ({
	getAccountByDiscordId: () => new Promise(() => {}),
	getLinkedDiscordId: async () => null,
}));
mock.module("../lib/db/account", () => permission);
const { ACCOUNT_LOOKUP_MS, discordActor, withTimeout } = await import("../lib/serverAccess");

describe("withTimeout", () => {
	test("gives the value when it comes in time", async () => {
		expect(await withTimeout(Promise.resolve(7), 50)).toBe(7);
	});
	test("gives null when the lookup is slow", async () => {
		const slow = new Promise<number>((resolve) => setTimeout(() => resolve(7), 200));
		expect(await withTimeout(slow, 10)).toBeNull();
	});
});

describe("discordActor", () => {
	test("a slow account lookup does not hold the reply past Discord's 3 s", async () => {
		const member = {
			id: "1",
			guild: { id: "10" },
			permissions: { has: () => false },
			roles: { cache: new Map() },
		} as unknown as GuildMember;
		const started = Date.now();
		const actor = await discordActor(member);
		expect(Date.now() - started).toBeLessThan(3000);
		expect(ACCOUNT_LOOKUP_MS).toBeLessThan(3000);
		expect(actor.webAdmin).toBe(false);
	});
});
