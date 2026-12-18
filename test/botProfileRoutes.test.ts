import { describe, expect, test } from "bun:test";
import { ProfileRefused } from "../lib/botProfile";

// The routes reach the database module, which only wants a URL to exist; nothing connects.
const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const { sendRefusal } = await import("../lib/server/botProfileRoutes");
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

/** Just enough of express's Response to see what was answered. */
function fakeRes() {
	const sent: { status?: number; body?: unknown } = {};
	const res = {
		status(code: number) {
			sent.status = code;
			return res;
		},
		json(body: unknown) {
			sent.body = body;
			return res;
		},
	};
	return { res: res as unknown as import("express").Response, sent };
}

describe("a refused profile change", () => {
	test("a Discord 5xx may have been applied: 504 maybe-applied", () => {
		for (const status of [500, 502, 503]) {
			const { res, sent } = fakeRes();
			sendRefusal(res, new ProfileRefused(status, "Bad Gateway", null));
			expect(sent).toEqual({
				status: 504,
				body: { error: "maybe-applied", message: "Bad Gateway", retryAfter: null },
			});
		}
	});

	test("a rate limit is still a 429 with its wait", () => {
		const { res, sent } = fakeRes();
		sendRefusal(res, new ProfileRefused(429, "You are changing your username too fast", 3600));
		expect(sent).toEqual({
			status: 429,
			body: { error: "rate-limited", message: "You are changing your username too fast", retryAfter: 3600 },
		});
	});

	test("any other refusal is a 400", () => {
		const { res, sent } = fakeRes();
		sendRefusal(res, new ProfileRefused(400, "Invalid Form Body", null));
		expect(sent).toEqual({
			status: 400,
			body: { error: "discord-refused", message: "Invalid Form Body", retryAfter: null },
		});
	});
});
