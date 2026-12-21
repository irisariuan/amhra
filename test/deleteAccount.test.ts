import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Permission } from "../lib/db/permission";
import { setPrivacy } from "../lib/privacy";
import { openTicket, ticketsOf, useTicketFile } from "../lib/tickets";
import { userSetting, useUserSettingFile } from "../lib/userSetting";

// The module reaches the database module, which only wants a URL to exist; nothing connects.
const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const { deleteAccount } = await import("../lib/deleteAccount");
type AccountDb = import("../lib/deleteAccount").AccountDb;
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

const dir = mkdtempSync(join(tmpdir(), "delete-account-"));
useUserSettingFile(join(dir, "users.json"));
useTicketFile(join(dir, "tickets.json"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A database with one linked account and some others, by permission. */
function fakeDb(mine: number | null, others: number[], fail?: "lookup" | "delete") {
	const deleted: string[] = [];
	const db = {
		discordIdentity: {
			findUnique: async () => {
				if (fail === "lookup") throw new Error("down");
				return mine === null ? null : { accountId: "acc-1" };
			},
		},
		account: {
			findUnique: async () => (mine === null ? null : { id: "acc-1", permission: mine }),
			findMany: async () => others.map((permission) => ({ permission })),
			delete: async ({ where }: { where: { id: string } }) => {
				if (fail === "delete") throw new Error("down");
				deleted.push(where.id);
			},
		},
	};
	return { db: db as unknown as AccountDb, deleted };
}

describe("deleteAccount", () => {
	test("deletes the linked dashboard account", async () => {
		const { db, deleted } = fakeDb(Permission.User, []);
		setPrivacy("u1", { listenHistory: true });
		expect(await deleteAccount("u1", db)).toMatchObject({ dashboardAccount: true });
		expect(deleted).toEqual(["acc-1"]);
		expect(userSetting("u1")).toEqual({});
	});

	test("deletes the help tickets of the deleted dashboard account, and no one else's", async () => {
		const owner = (accountId: string) => ({ accountId, displayName: null, discordId: null, discordName: null });
		const input = { category: "other", subject: "Hi", body: "Hello there" } as const;
		openTicket(owner("acc-1"), input);
		openTicket(owner("acc-other"), input);
		const { db } = fakeDb(Permission.User, []);
		await deleteAccount("u6", db);
		expect(ticketsOf("acc-1")).toEqual([]);
		expect(ticketsOf("acc-other")).toHaveLength(1);
	});

	test("keeps the tickets when the dashboard account could not be deleted", async () => {
		const input = { category: "other", subject: "Hi", body: "Hello there" } as const;
		openTicket({ accountId: "acc-1", displayName: null, discordId: null, discordName: null }, input);
		await deleteAccount("u7", fakeDb(Permission.User, [], "delete").db);
		expect(ticketsOf("acc-1")).toHaveLength(1);
	});

	test("no linked account is not a failure", async () => {
		const { db } = fakeDb(null, []);
		expect(await deleteAccount("u2", db)).toMatchObject({ dashboardAccount: false });
	});

	test("a database error is reported as failed, not deleted", async () => {
		expect(await deleteAccount("u3", fakeDb(Permission.User, [], "delete").db)).toMatchObject({
			dashboardAccount: "failed",
		});
		expect(await deleteAccount("u3", fakeDb(Permission.User, [], "lookup").db)).toMatchObject({
			dashboardAccount: "failed",
		});
	});

	test("refuses, deleting nothing, when theirs is the last account able to manage admins", async () => {
		setPrivacy("u4", { usageHistory: false });
		const { db, deleted } = fakeDb(Permission.User | Permission.Admin, [Permission.User, Permission.Logs]);
		expect(await deleteAccount("u4", db)).toEqual({ lastAdmin: true });
		expect(deleted).toEqual([]);
		expect(userSetting("u4")).toEqual({ privacy: { usageHistory: false } });
	});

	test("deletes an admin when another account can still manage admins", async () => {
		const { db, deleted } = fakeDb(Permission.ManageAdmins, [Permission.Admin]);
		expect(await deleteAccount("u5", db)).toMatchObject({ dashboardAccount: true });
		expect(deleted).toEqual(["acc-1"]);
	});
});
