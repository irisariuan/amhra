import { describe, expect, test } from "bun:test";
import type { Account } from "@prisma/client";
import { Permission } from "../lib/db/permission";

// The routes reach the database module, which only wants a URL to exist; nothing connects.
const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const { topicsAllowed } = await import("../lib/server/playLimitRoutes");
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

const account = (permission: number, type = "web") => ({ id: "a", type, permission }) as unknown as Account;

describe("topic limits for every server", () => {
	test("take the AiReview flag, as they make the model judge every server's songs", () => {
		expect(topicsAllowed("global", account(Permission.User | Permission.AiReview))).toBe(true);
		expect(topicsAllowed("global", account(Permission.User | Permission.Admin))).toBe(true);
	});
	test("the Servers flag alone is not enough", () => {
		expect(topicsAllowed("global", account(Permission.User | Permission.Servers))).toBe(false);
	});
	test("nor is an anonymous account, or none", () => {
		expect(topicsAllowed("global", account(Permission.User | Permission.AiReview, "anonymous"))).toBe(false);
		expect(topicsAllowed("global", null)).toBe(false);
	});
});
