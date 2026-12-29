import { describe, expect, test } from "bun:test";
import { type Setting, upToDate } from "../lib/setting";
import { applySettingPatch, changedKeys, unsetKeysFrom } from "../lib/settingPatch";

/**
 * A key missing from setting.json means "use the default", and the dashboard
 * marks those with a gray tick. Returning a setting to its default therefore
 * has to remove the key, which a merge alone never did.
 */

const rules = {
	writable: new Set(["CLIENT_ID", "SEEK", "AUTO_UPGRADE", "NATIVE_FETCH_BIN", "TOKEN"]),
	privateKeys: new Set(["TOKEN"]),
	required: new Set(["CLIENT_ID"]),
};

describe("applySettingPatch", () => {
	test("removes unset keys and keeps the rest", () => {
		const result = applySettingPatch(
			{ CLIENT_ID: "1", SEEK: true, AUTO_UPGRADE: false, LEGACY: 3 },
			{ SEEK: false },
			["AUTO_UPGRADE"],
			rules,
		);
		expect(result).toEqual({ next: { CLIENT_ID: "1", SEEK: false, LEGACY: 3 } });
	});

	test("a value equal to the default is still written, not dropped", () => {
		const result = applySettingPatch({ CLIENT_ID: "1" }, { AUTO_UPGRADE: true }, [], rules);
		expect(result).toEqual({ next: { CLIENT_ID: "1", AUTO_UPGRADE: true } });
	});

	test("ignores keys it may not write", () => {
		const result = applySettingPatch({ CLIENT_ID: "1" }, { TOKEN: "x", OTHER: 1 }, [], rules);
		expect(result).toEqual({ next: { CLIENT_ID: "1" } });
	});

	test("refuses to remove a required, private or unknown key", () => {
		for (const key of ["CLIENT_ID", "TOKEN", "OTHER"]) {
			expect("error" in applySettingPatch({ CLIENT_ID: "1" }, {}, [key], rules)).toBe(true);
		}
	});

	test("an emptied text goes back to its default, unless it is required", () => {
		const result = applySettingPatch({ CLIENT_ID: "1", NATIVE_FETCH_BIN: "/bin/x" }, { NATIVE_FETCH_BIN: "" }, [], rules);
		expect(result).toEqual({ next: { CLIENT_ID: "1" } });
		expect("error" in applySettingPatch({ CLIENT_ID: "1" }, { CLIENT_ID: "" }, [], rules)).toBe(true);
	});

	test("refuses a key that is both set and unset", () => {
		expect("error" in applySettingPatch({}, { SEEK: true }, ["SEEK"], rules)).toBe(true);
	});
});

describe("unsetKeysFrom", () => {
	test("reads a list of keys, or none", () => {
		expect(unsetKeysFrom({ $unset: ["SEEK"] })).toEqual(["SEEK"]);
		expect(unsetKeysFrom({ SEEK: true })).toEqual([]);
	});

	test("rejects anything else", () => {
		expect(unsetKeysFrom({ $unset: "SEEK" })).toBeNull();
		expect(unsetKeysFrom({ $unset: [1] })).toBeNull();
	});
});

describe("upToDate", () => {
	test("drops settings that were removed, and keeps everything else", () => {
		const saved = { CLIENT_ID: "1", PREFIX: "!", MESSAGE_LOGGING: true, VOICE_LOGGING: false, PRELOAD: [], LEGACY: 3 };
		expect(upToDate(saved as Partial<Setting>)).toEqual({ CLIENT_ID: "1", LEGACY: 3 } as Partial<Setting>);
	});

	test("drops the switches and buffers of the old TypeScript voice", () => {
		const saved = {
			CLIENT_ID: "1",
			USE_RUST_VOICE: false,
			USE_NATIVE_FETCH: false,
			USE_YOUTUBE_DL: true,
			MAX_REPLAY_BUFFER_IN_SEC: 30,
			MAX_STREAM_BUFFER_IN_MB: 34,
			NATIVE_NO_CACHE: true,
		};
		expect(upToDate(saved as Partial<Setting>)).toEqual({ CLIENT_ID: "1", NATIVE_NO_CACHE: true });
	});
});

describe("upToDate, for values that were saved badly", () => {
	const mended = (saved: object) => upToDate({ ...saved } as Partial<Setting>) as object;

	test("an empty text is unset, but a required one stays to be seen", () => {
		expect(mended({ CLIENT_ID: "", NATIVE_FETCH_BIN: "", WEBSITE: null })).toEqual({ CLIENT_ID: "", WEBSITE: null });
	});

	test("a cache limit of 0 is none", () => {
		expect(mended({ MAX_CACHE_IN_GB: 0 })).toEqual({});
		expect(mended({ MAX_CACHE_IN_GB: 0.5 })).toEqual({ MAX_CACHE_IN_GB: 0.5 });
	});

	test("banned IDs stay until they are moved", () => {
		expect(mended({ BANNED_IDS: ["a"] })).toEqual({ BANNED_IDS: ["a"] });
	});
});

describe("changedKeys", () => {
	test("names what was set, changed or taken out, and nothing else", () => {
		expect(changedKeys({ A: 1, B: [1], C: "x", D: 2 }, { A: 1, B: [1], D: 3, E: true })).toEqual(["C", "D", "E"]);
		expect(changedKeys({ A: [1] }, { A: [1] })).toEqual([]);
	});
});
