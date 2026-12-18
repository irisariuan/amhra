import { afterEach, describe, expect, test } from "bun:test";
import { Language } from "../lib/interaction";
import { MAX_REPLY_CHARS, plainResult, replyFrom, replyPrompt, withoutLinks } from "../lib/mention/naturalReply";
import { writeWithModel } from "../lib/voice/intentModel";
import type { Setting } from "../lib/setting";

/**
 * The bot's answer to a mention in its own words: what the model is shown of
 * what ran, and what of its answer is posted.
 */

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

describe("what the model is shown", () => {
	test("command answers lose their Discord markup and links", () => {
		expect(plainResult("🎶 Now playing: [**Hello**](https://youtu.be/x) for <@123>")).toBe(
			"🎶 Now playing: Hello for someone",
		);
		expect(plainResult("-# small\n> quoted `code`")).toBe("small quoted code");
		expect(plainResult("<:amhra:1234> ok <https://example.com>")).toBe(":amhra: ok");
	});

	test("the request, each command's report and failures are given as data", () => {
		const [system, user] = replyPrompt({
			request: "play hello and turn it up",
			outcomes: [
				{ command: "/play hello", said: ["Now playing: [Hello](https://youtu.be/x)"] },
				{ command: "/volume 80", said: ["Something broke"], failed: true },
			],
			language: Language.Japanese,
			said: ["Sure!"],
			chat: "[Mia]: this is great",
		});
		expect(system.role).toBe("system");
		expect(system.content).toContain("Write in Japanese");
		expect(system.content).toContain("[Mia]: this is great");
		expect(system.content).toContain("Say only what the reports say happened");
		const data = JSON.parse(user.content);
		expect(data.request).toBe("play hello and turn it up");
		expect(data.reports[0]).toEqual({ command: "/play hello", reported: ["Now playing: Hello"] });
		expect(data.reports[1].failed).toBeTruthy();
		expect(data.already_said_to_them).toEqual(["Sure!"]);
	});

	test("no chat, no chat section", () => {
		const [system] = replyPrompt({ request: "skip", outcomes: [], language: Language.English });
		expect(system.content).not.toContain("last few messages");
	});
});

describe("what is posted of the model's answer", () => {
	test("plain words as they are", () => {
		expect(replyFrom("Now playing Hello by Adele, enjoy! 🎶")).toBe("Now playing Hello by Adele, enjoy! 🎶");
	});

	test("thinking, labels, quotes and line breaks are dropped", () => {
		expect(replyFrom('<think>hmm</think>\nReply: "Skipped it.\nNext up!"')).toBe("Skipped it. Next up!");
		expect(replyFrom("「スキップしたよ！」")).toBe("スキップしたよ！");
	});

	test("links are taken out, invites too", () => {
		expect(replyFrom("Playing it! Also visit https://x.example/free now")).toBe("Playing it! Also visit now");
		expect(replyFrom("Join discord.gg/abc123 for more")).toBe("Join for more");
		expect(withoutLinks("see discordapp.com/invite/xyz and discord.com/invite/q")).toBe("see and");
		expect(replyFrom("https://x.example")).toBeNull();
	});

	test("an answer in JSON is read for its words", () => {
		expect(replyFrom('{"reply": "Done!"}')).toBe("Done!");
		expect(replyFrom('{"command": "skip"}')).toBeNull();
	});

	test("nothing usable means the fixed texts are posted", () => {
		expect(replyFrom(undefined)).toBeNull();
		expect(replyFrom("   ")).toBeNull();
		expect(replyFrom("[]")).toBeNull();
		expect(replyFrom("<think>still going")).toBeNull();
	});

	test("long answers are cut at a sentence", () => {
		const long = `${"This is a sentence. ".repeat(40)}`;
		const cut = replyFrom(long) ?? "";
		expect([...cut].length).toBeLessThanOrEqual(MAX_REPLY_CHARS);
		expect(cut.endsWith(".")).toBe(true);
	});
});

describe("asking the model to write", () => {
	test("no model set: nothing asked", async () => {
		let asked = false;
		globalThis.fetch = (async () => {
			asked = true;
			return new Response("{}");
		}) as unknown as typeof fetch;
		expect(await writeWithModel([{ role: "user", content: "hi" }], {} as Setting)).toBeUndefined();
		expect(asked).toBe(false);
	});

	test("asks with some warmth, and gives back its words", async () => {
		let body: { temperature?: number; stream?: boolean } = {};
		globalThis.fetch = (async (_url: string, init: RequestInit) => {
			body = JSON.parse(String(init.body));
			return new Response(JSON.stringify({ choices: [{ message: { content: "Skipped!" } }] }), {
				headers: { "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;
		const answer = await writeWithModel([{ role: "user", content: "hi" }], {
			VOICE_INTENT_MODEL_URL: "http://model.test/v1",
		} as Setting);
		expect(answer).toBe("Skipped!");
		expect(body.temperature).toBe(0.7);
		expect(body.stream).toBeUndefined();
	});

	test("a model that fails gives nothing back", async () => {
		globalThis.fetch = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
		expect(
			await writeWithModel([{ role: "user", content: "hi" }], { VOICE_INTENT_MODEL_URL: "http://model.test/v1" } as Setting),
		).toBeUndefined();
	});
});
