import { describe, expect, test } from "bun:test";

// The database is never reached here. Importing lib/serverAccess loads the
// account store, which only wants a URL to exist; nothing connects. Bun keeps a
// module mock for the rest of the run, so stubbing those modules would break
// later test files that import their other exports.
const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const { withTimeout } = await import("../lib/serverAccess");
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

describe("withTimeout", () => {
	test("gives the value when it comes in time", async () => {
		expect(await withTimeout(Promise.resolve(7), 50)).toBe(7);
	});
	test("gives null when the lookup is slow", async () => {
		const slow = new Promise<number>((resolve) => setTimeout(() => resolve(7), 200));
		expect(await withTimeout(slow, 10)).toBeNull();
	});
});
