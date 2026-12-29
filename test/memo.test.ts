import { describe, expect, test } from "bun:test";
import { Memo } from "../lib/memo";

describe("Memo", () => {
	test("callers asking at once share one lookup", async () => {
		const memo = new Memo<string, number>(1000, 10);
		let calls = 0;
		const load = async () => {
			calls++;
			await Bun.sleep(5);
			return 42;
		};
		const results = await Promise.all([memo.get("a", load), memo.get("a", load), memo.get("a", load)]);
		expect(results).toEqual([42, 42, 42]);
		expect(calls).toBe(1);
	});

	test("an entry is reused until it is too old", async () => {
		const memo = new Memo<string, number>(1000, 10);
		let calls = 0;
		const load = async () => ++calls;
		expect(await memo.get("a", load, 0)).toBe(1);
		expect(await memo.get("a", load, 999)).toBe(1);
		expect(await memo.get("a", load, 1000)).toBe(2);
	});

	test("how long can depend on the entry", async () => {
		const memo = new Memo<string, string>((value) => (value === "live" ? 10 : 1000), 10);
		memo.set("a", "live", 0);
		memo.set("b", "song", 0);
		expect([memo.peek("a", 9), memo.peek("a", 10), memo.peek("b", 999)]).toEqual(["live", undefined, "song"]);
	});

	test("the oldest entry goes first past the size limit", async () => {
		const memo = new Memo<string, string>(1000, 2);
		await memo.get("a", async () => "a");
		await memo.get("b", async () => "b");
		await memo.get("c", async () => "c");
		expect(memo.size).toBe(2);
		let reloaded = false;
		await memo.get("a", async () => ((reloaded = true), "a"));
		expect(reloaded).toBe(true);
	});

	test("failures and skipped results are not kept", async () => {
		const memo = new Memo<string, number[]>(1000, 10, (v) => v.length === 0);
		await expect(memo.get("x", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
		expect(await memo.get("x", async () => [])).toEqual([]);
		expect(memo.size).toBe(0);
		expect(await memo.get("x", async () => [1])).toEqual([1]);
		expect(memo.size).toBe(1);
	});
});
