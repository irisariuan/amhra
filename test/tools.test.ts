import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "dotenv";
import {
	envValue,
	isHost,
	isHttpUrl,
	isSnowflake,
	mergeEnv,
	parseLogFiles,
	parsePositive,
	parseWholeNumber,
	writeEnv,
} from "../tools/shared";

/**
 * The checks the setup tool's prompts use, and the `.env` writer. Each case
 * here is one the old regexes let through or turned away by mistake.
 */

describe("setup input checks", () => {
	test("a Discord id is only digits, 17 to 20 of them", () => {
		expect(isSnowflake("123456789012345678")).toBe(true);
		expect(isSnowflake("abc123456789012345678")).toBe(false);
		expect(isSnowflake("1")).toBe(false);
	});

	test("ports are whole numbers in range, not single characters", () => {
		expect(parseWholeNumber("3000", 1, 65535)).toBe(3000);
		expect(parseWholeNumber("99999", 1, 65535)).toBeUndefined();
		expect(parseWholeNumber("0", 1, 65535)).toBeUndefined();
		expect(parseWholeNumber("a1", 1, 65535)).toBeUndefined();
		expect(parseWholeNumber("80abc", 1, 65535)).toBeUndefined();
	});

	test("positive numbers reject blanks, zero and words", () => {
		expect(parsePositive("1.5")).toBe(1.5);
		expect(parsePositive("")).toBeUndefined();
		expect(parsePositive("0")).toBeUndefined();
		expect(parsePositive("Infinity")).toBeUndefined();
	});

	test("the website is a bare host, with an optional port", () => {
		expect(isHost("amhra.example.com")).toBe(true);
		expect(isHost("localhost:3000")).toBe(true);
		expect(isHost("https://amhra.example.com")).toBe(false);
		expect(isHost("amhra.example.com/dashboard")).toBe(false);
		expect(isHost("user@amhra.example.com")).toBe(false);
	});

	test("the redirect URI is a full http(s) address", () => {
		expect(isHttpUrl("http://localhost:3000/callback")).toBe(true);
		expect(isHttpUrl("ftp://x.example/callback")).toBe(false);
		expect(isHttpUrl("localhost/callback")).toBe(false);
	});

	test("the default log list passes, and unknown names are named", () => {
		expect(parseLogFiles("errim,error,errwn,express,main")).toEqual([
			"errim",
			"error",
			"errwn",
			"express",
			"main",
		]);
		expect(parseLogFiles(" main , main ,")).toEqual(["main"]);
		expect(parseLogFiles("main,message")).toContain('"message"');
	});
});

describe(".env writing", () => {
	const dir = mkdtempSync(join(tmpdir(), "amhra-tools-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	test("replaces a variable instead of adding a second one", () => {
		const out = mergeEnv("TOKEN=old\nexport OAUTH_TOKEN=x\nOTHER=1\n", {
			TOKEN: "new",
			OAUTH_TOKEN: "y",
			TESTING_TOKEN: "",
		});
		expect(out).toBe("TOKEN=new\nOAUTH_TOKEN=y\nOTHER=1\n");
	});

	test("values dotenv would misread come back the same", () => {
		for (const value of ["a b", "x#y", "it's", `say "hi" it's`, "back\\slash"]) {
			expect(parse(`K=${envValue(value)}`).K).toBe(value);
		}
	});

	test("the file is readable by its owner only, also when it existed", () => {
		if (process.platform === "win32") return;
		const path = join(dir, ".env");
		writeFileSync(path, "OTHER=1\n", { mode: 0o644 });
		writeEnv(path, { TOKEN: "t" });
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readFileSync(path, "utf8")).toBe("OTHER=1\nTOKEN=t\n");
	});
});
