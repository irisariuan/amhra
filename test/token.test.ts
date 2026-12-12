import { describe, expect, mock, test } from "bun:test";
import { generateToken } from "../lib/token";

/**
 * Session and dashboard-link tokens are the only thing standing between a
 * stranger and someone's account, so these tests pin what they must be: the
 * asked-for length, plain letters and digits (they travel in URLs and headers),
 * never repeating, and never drawn from Math.random.
 */
describe("generateToken", () => {
	test("returns exactly the requested length", () => {
		for (const length of [1, 16, 48, 64, 200]) {
			expect(generateToken(length)).toHaveLength(length);
		}
	});

	test("uses only letters and digits", () => {
		expect(generateToken(4096)).toMatch(/^[A-Za-z0-9]+$/);
	});

	test("does not repeat", () => {
		const seen = new Set<string>();
		for (let i = 0; i < 2000; i++) seen.add(generateToken(64));
		expect(seen.size).toBe(2000);
	});

	test("spreads characters evenly over the alphabet", () => {
		// 62 symbols × ~1000 draws each. A biased or broken source shows up as
		// a symbol that is missing or wildly over-represented.
		const counts = new Map<string, number>();
		for (const ch of generateToken(62_000)) {
			counts.set(ch, (counts.get(ch) ?? 0) + 1);
		}
		expect(counts.size).toBe(62);
		for (const count of counts.values()) {
			expect(count).toBeGreaterThan(800);
			expect(count).toBeLessThan(1200);
		}
	});

	test("never calls Math.random", () => {
		const original = Math.random;
		const spy = mock(() => 0.5);
		Math.random = spy;
		try {
			const a = generateToken(64);
			const b = generateToken(64);
			expect(a).not.toBe(b);
			expect(spy).not.toHaveBeenCalled();
		} finally {
			Math.random = original;
		}
	});

	test("rejects lengths that cannot make a token", () => {
		expect(() => generateToken(0)).toThrow(RangeError);
		expect(() => generateToken(-1)).toThrow(RangeError);
		expect(() => generateToken(1.5)).toThrow(RangeError);
	});
});
