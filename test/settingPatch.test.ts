import { describe, expect, test } from "bun:test";
import { type Setting, upToDate } from "../lib/setting";
import { applySettingPatch, unsetKeysFrom } from "../lib/settingPatch";

/**
 * A key missing from setting.json means "use the default", and the dashboard
 * marks those with a gray tick. Returning a setting to its default therefore
 * has to remove the key, which a merge alone never did.
 */

const rules = {
	writable: new Set(["CLIENT_ID", "SEEK", "AUTO_UPGRADE", "TOKEN"]),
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
});
