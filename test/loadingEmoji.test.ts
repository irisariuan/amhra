import { describe, expect, test } from "bun:test";
import type { Client } from "discord.js";
import { findLoadingEmojis, loadingEmoji, loadingEmojiText, pickLoading } from "../lib/loadingEmoji";

describe("loadingEmojiText", () => {
	test("finds the three by name, in order, animated or not", () => {
		const text = loadingEmojiText([
			{ id: "3", name: "loading3", animated: true },
			{ id: "9", name: "party", animated: true },
			{ id: "1", name: "loading1", animated: true },
			{ id: "2", name: "loading2", animated: false },
		]);
		expect(text).toEqual(["<a:loading1:1>", "<:loading2:2>", "<a:loading3:3>"]);
	});

	test("keeps the first of two with the same name, and skips ones without an id", () => {
		const text = loadingEmojiText([
			{ id: null, name: "loading1", animated: true },
			{ id: "5", name: "loading1", animated: true },
			{ id: "6", name: "loading1", animated: true },
		]);
		expect(text).toEqual(["<a:loading1:5>"]);
	});

	test("none found", () => {
		expect(loadingEmojiText([{ id: "1", name: "spin", animated: true }])).toEqual([]);
	});
});

describe("pickLoading", () => {
	test("falls back when there are none", () => {
		expect(pickLoading([], "…")).toBe("…");
	});

	test("picks across the whole list", () => {
		const list = ["a", "b", "c"];
		expect(pickLoading(list, "…", () => 0)).toBe("a");
		expect(pickLoading(list, "…", () => 0.5)).toBe("b");
		expect(pickLoading(list, "…", () => 0.999)).toBe("c");
	});
});

describe("findLoadingEmojis", () => {
	test("a failed lookup is tried again until one gets through", async () => {
		let calls = 0;
		const client = {
			application: {
				emojis: {
					fetch: async () => {
						calls++;
						if (calls === 1) throw new Error("Discord is away");
						return new Map([["7", { id: "7", name: "loading1", animated: true }]]);
					},
				},
			},
		} as unknown as Client<true>;
		await findLoadingEmojis(client, 5);
		expect(loadingEmoji("…")).toBe("…");
		await Bun.sleep(50);
		expect(calls).toBe(2);
		expect(loadingEmoji("…")).toBe("<a:loading1:7>");
	});
});
