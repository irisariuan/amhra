import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { ActivityType } from "discord.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	discordPresence,
	editHelperProfile,
	forgetHelperBanner,
	botDescription,
	editDescription,
	forgetBotDescription,
	helperBanner,
	profileRequestSchema,
	resolveFromMain,
	helperOverrides,
	helperPresence,
	presenceSchema,
	ProfileRefused,
	profileSchema,
	ProfileTimedOut,
	refusal,
	savePresence,
	storedPresence,
	useBotPresenceFile,
	type Presence,
} from "../lib/botProfile";

const dir = mkdtempSync(join(tmpdir(), "amhra-presence-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const idle: Presence = { status: "idle", activity: { kind: "listening", text: "/play" } };
const busy: Presence = { status: "dnd", activity: { kind: "custom", text: "Fixing things" } };

describe("bot presence", () => {
	let n = 0;
	beforeEach(() => useBotPresenceFile(join(dir, `presence-${n++}.json`)));

	test("nothing stored is plain online with no activity", () => {
		expect(storedPresence("main")).toBeNull();
		expect(discordPresence(null)).toEqual({ status: "online", activities: [] });
	});

	test("a helper shows its own entry, else the shared one", () => {
		savePresence("helpers", idle);
		savePresence("h2", busy);
		expect(helperPresence("h1")).toEqual(idle);
		expect(helperPresence("h2")).toEqual(busy);
		expect(helperOverrides()).toEqual({ h2: busy });
		// Taking the override out falls back to the shared one
		savePresence("h2", null);
		expect(helperPresence("h2")).toEqual(idle);
		expect(helperOverrides()).toEqual({});
	});

	test("the main bot's entry is not a helper override", () => {
		savePresence("main", busy);
		expect(helperOverrides()).toEqual({});
		expect(helperPresence("h1")).toBeNull();
	});

	test("a custom status is sent as Discord wants it", () => {
		expect(discordPresence(busy)).toEqual({
			status: "dnd",
			activities: [{ type: ActivityType.Custom, name: "Custom Status", state: "Fixing things" }],
		});
		expect(discordPresence(idle)).toEqual({
			status: "idle",
			activities: [{ type: ActivityType.Listening, name: "/play" }],
		});
	});

	test("streaming keeps its link; other kinds may not have one", () => {
		const streaming = { status: "online", activity: { kind: "streaming", text: "Live", url: "https://twitch.tv/someone" } };
		expect(presenceSchema.safeParse(streaming).success).toBe(true);
		expect(discordPresence(presenceSchema.parse(streaming)).activities?.[0]).toEqual({
			type: ActivityType.Streaming,
			name: "Live",
			url: "https://twitch.tv/someone",
		});
		expect(
			presenceSchema.safeParse({ ...streaming, activity: { ...streaming.activity, url: "https://example.com/x" } }).success,
		).toBe(false);
		expect(
			presenceSchema.safeParse({ status: "online", activity: { kind: "playing", text: "x", url: "https://twitch.tv/a" } })
				.success,
		).toBe(false);
	});

	test("text Discord would refuse is refused here", () => {
		expect(presenceSchema.safeParse({ status: "away", activity: null }).success).toBe(false);
		expect(presenceSchema.safeParse({ status: "online", activity: { kind: "playing", text: "   " } }).success).toBe(false);
		expect(
			presenceSchema.safeParse({ status: "online", activity: { kind: "playing", text: "x".repeat(129) } }).success,
		).toBe(false);
	});
});

describe("bot profile", () => {
	test("a change needs something in it, and pictures must be images", () => {
		expect(profileSchema.safeParse({}).success).toBe(false);
		expect(profileSchema.safeParse({ username: "A" }).success).toBe(false);
		expect(profileSchema.safeParse({ avatar: null }).success).toBe(true);
		expect(profileSchema.safeParse({ avatar: "data:image/png;base64,iVBORw0KGgo=" }).success).toBe(true);
		expect(profileSchema.safeParse({ avatar: "data:text/html;base64,PGI+" }).success).toBe(false);
		expect(profileSchema.safeParse({ avatar: "https://example.com/a.png" }).success).toBe(false);
	});

	test("a helper's profile is changed with its own token", async () => {
		let seen: { url: string; init: RequestInit } | null = null;
		const fake = (async (url: string, init: RequestInit) => {
			seen = { url, init };
			return new Response(JSON.stringify({ id: "1", username: "Helper", avatar: "abc" }), { status: 200 });
		}) as unknown as typeof fetch;
		const result = await editHelperProfile("tok", { username: "Helper" }, fake);
		expect(result).toEqual({ username: "Helper", avatar: "abc" });
		expect(seen!.url).toBe("https://discord.com/api/v10/users/@me");
		expect(seen!.init.method).toBe("PATCH");
		expect((seen!.init.headers as Record<string, string>).Authorization).toBe("Bot tok");
	});

	test("Discord's refusal comes back readable", async () => {
		const fake = (async () =>
			new Response(
				JSON.stringify({
					code: 50035,
					message: "Invalid Form Body",
					errors: { username: { _errors: [{ code: "USERNAME_RATE_LIMIT", message: "You are changing your username too fast." }] } },
				}),
				{ status: 400 },
			)) as unknown as typeof fetch;
		const error = await editHelperProfile("tok", { username: "Again" }, fake).catch((e) => e);
		expect(error).toBeInstanceOf(ProfileRefused);
		expect(error.discordMessage).toBe("You are changing your username too fast.");
		expect(refusal(429, { message: "You are being rate limited.", retry_after: 12.5 }).retryAfter).toBe(12.5);
	});

	test("a 429 from Discord comes back as a refusal with its wait", async () => {
		const fake = (async () =>
			new Response(JSON.stringify({ message: "You are being rate limited.", retry_after: 1800, global: false }), {
				status: 429,
			})) as unknown as typeof fetch;
		const error = await editHelperProfile("tok", { username: "Again" }, fake).catch((e) => e);
		expect(error).toBeInstanceOf(ProfileRefused);
		expect(error.status).toBe(429);
		expect(error.retryAfter).toBe(1800);
		expect(error.discordMessage).toBe("You are being rate limited.");
	});

	test("a timeout says the change may have been made", async () => {
		const fake = (async () => {
			throw new DOMException("The operation timed out.", "TimeoutError");
		}) as unknown as typeof fetch;
		const error = await editHelperProfile("tok", { username: "Late" }, fake).catch((e) => e);
		expect(error).toBeInstanceOf(ProfileTimedOut);
	});
});

describe("helper banners", () => {
	const reply = (banner: string | null) =>
		(async () => new Response(JSON.stringify({ id: "u", banner }), { status: 200 })) as unknown as typeof fetch;

	test("read with the helper's token, kept a minute, then read again", async () => {
		let calls = 0;
		const fetcher = (async (_url: string, init: RequestInit) => {
			calls++;
			expect((init.headers as Record<string, string>).Authorization).toBe("Bot tok");
			return new Response(JSON.stringify({ banner: `b${calls}` }), { status: 200 });
		}) as unknown as typeof fetch;
		expect(await helperBanner("hb1", "tok", fetcher, 1_000)).toBe("b1");
		expect(await helperBanner("hb1", "tok", fetcher, 30_000)).toBe("b1");
		expect(await helperBanner("hb1", "tok", fetcher, 62_000)).toBe("b2");
		expect(calls).toBe(2);
	});

	test("a change forgets the cached banner", async () => {
		expect(await helperBanner("hb2", "tok", reply("old"), 1_000)).toBe("old");
		forgetHelperBanner("hb2");
		expect(await helperBanner("hb2", "tok", reply(null), 2_000)).toBeNull();
	});

	test("a failed read keeps the last known banner and does not throw", async () => {
		expect(await helperBanner("hb3", "tok", reply("kept"), 1_000)).toBe("kept");
		const down = (async () => {
			throw new Error("offline");
		}) as unknown as typeof fetch;
		expect(await helperBanner("hb3", "tok", down, 100_000)).toBe("kept");
		const refused = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
		expect(await helperBanner("hb3", "tok", refused, 100_000)).toBe("kept");
		expect(await helperBanner("hb4", null, down, 1_000)).toBeNull();
	});

	test("a read that raced a change is not cached", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const slow = (async () => {
			await gate;
			return new Response(JSON.stringify({ banner: "stale" }), { status: 200 });
		}) as unknown as typeof fetch;
		const pending = helperBanner("hb5", "tok", slow, 1_000);
		forgetHelperBanner("hb5");
		release();
		expect(await pending).toBe("stale");
		expect(await helperBanner("hb5", "tok", reply("fresh"), 2_000)).toBe("fresh");
	});
});

describe("copying the main bot's pictures to a helper", () => {
	const main = { userId: "42", avatar: "av", banner: "a_bn" };

	test("\"main\" is taken for pictures only", () => {
		expect(profileRequestSchema.safeParse({ banner: "main" }).success).toBe(true);
		expect(profileRequestSchema.safeParse({ avatar: "main", banner: null }).success).toBe(true);
		expect(profileRequestSchema.safeParse({ banner: "mainx" }).success).toBe(false);
		expect(profileRequestSchema.safeParse({}).success).toBe(false);
	});

	test("downloads the main bot's picture as a data URL, animated kept", async () => {
		const asked: string[] = [];
		const fetcher = (async (url: string) => {
			asked.push(url);
			return new Response(new Uint8Array([1, 2, 3]), {
				status: 200,
				headers: { "content-type": url.includes(".gif") ? "image/gif" : "image/png" },
			});
		}) as unknown as typeof fetch;
		const change = await resolveFromMain({ avatar: "main", banner: "main", username: "Helper" }, main, fetcher);
		expect(asked).toEqual([
			"https://cdn.discordapp.com/avatars/42/av.png?size=1024",
			"https://cdn.discordapp.com/banners/42/a_bn.gif?size=1024",
		]);
		expect(change).toEqual({
			avatar: "data:image/png;base64,AQID",
			banner: "data:image/gif;base64,AQID",
			username: "Helper",
		});
	});

	test("a main bot with no banner clears the helper's", async () => {
		const never = (async () => {
			throw new Error("should not download");
		}) as unknown as typeof fetch;
		expect(await resolveFromMain({ banner: "main" }, { ...main, banner: null }, never)).toEqual({ banner: null });
	});

	test("a failed download or a non-picture is an error", async () => {
		const missing = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
		await expect(resolveFromMain({ avatar: "main" }, main, missing)).rejects.toThrow();
		const html = (async () =>
			new Response("<b>", { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
		await expect(resolveFromMain({ avatar: "main" }, main, html)).rejects.toThrow();
	});
});

describe("a bot's description", () => {
	test("is changed on the app, with the bot's own token, and may be empty", async () => {
		const seen: { url: string; init: RequestInit }[] = [];
		const fake = (async (url: string, init: RequestInit) => {
			seen.push({ url, init });
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		await editDescription("tok", "Plays music\nall night", fake);
		await editDescription("tok", "", fake);
		expect(seen.map(({ url }) => url)).toEqual(Array(2).fill("https://discord.com/api/v10/applications/@me"));
		expect(seen.map(({ init }) => init.body)).toEqual(['{"description":"Plays music\\nall night"}', '{"description":""}']);
		expect(seen[0]!.init.method).toBe("PATCH");
		expect((seen[0]!.init.headers as Record<string, string>).Authorization).toBe("Bot tok");
	});

	test("Discord's refusal is not swallowed", async () => {
		const fake = (async () => new Response('{"message":"Invalid Form Body"}', { status: 400 })) as unknown as typeof fetch;
		expect(await editDescription("tok", "x", fake).catch((e) => e)).toBeInstanceOf(ProfileRefused);
	});

	test("empty is told apart from unknown, and a change is read again", async () => {
		const reply = (body: object, status = 200) =>
			(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
		expect(await botDescription("d1", "tok", reply({}, 500), 1_000)).toBeNull();
		expect(await botDescription("d1", "tok", reply({ description: "" }), 1_000)).toBe("");
		forgetBotDescription("d1");
		expect(await botDescription("d1", "tok", reply({ description: "new" }), 2_000)).toBe("new");
	});
});
