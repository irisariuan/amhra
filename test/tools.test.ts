import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "dotenv";
import {
	envValue,
	envValueProblem,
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

	test("values that cannot read back the same are refused, not written", () => {
		// Bun expands `$` even inside single quotes, and dotenv keeps its `\$`
		// escape as written, so no form reads back the same under both.
		for (const value of ["c$d", "'$x'", "a${b}c", `it's "a" \`b\``]) {
			expect(envValueProblem(value)).toBeString();
			expect(() => envValue(value)).toThrow();
			expect(() => mergeEnv("", { TOKEN: value })).toThrow();
		}
		expect(envValueProblem(`say "hi" it's`)).toBeUndefined();
		expect(envValueProblem("plain.token-value_1")).toBeUndefined();
	});

	test("written values read back the same under Bun's own .env loader", () => {
		const cwd = mkdtempSync(join(dir, "bun-env-"));
		const values = ["a b", "x#y", "it's", `say "hi" it's`, "back\\slash"];
		writeFileSync(
			join(cwd, ".env"),
			values.map((value, i) => `K${i}=${envValue(value)}`).join("\n"),
		);
		const script = join(cwd, "print.ts");
		writeFileSync(
			script,
			`console.log(JSON.stringify(${JSON.stringify(values.map((_, i) => `K${i}`))}.map((k) => process.env[k])));`,
		);
		const result = Bun.spawnSync([process.execPath, script], { cwd, env: {} });
		expect(JSON.parse(result.stdout.toString())).toEqual(values);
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

describe("tool exit codes", () => {
	const dir = mkdtempSync(join(tmpdir(), "amhra-runtool-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const shared = join(import.meta.dir, "..", "tools", "shared.ts");

	// lib/voice/stream.ts, which the commands load, ends the process with 64
	// from `beforeExit`; the tools must still exit with their own code.
	function exitCodeOf(body: string) {
		const script = join(dir, `tool-${Math.random().toString(36).slice(2)}.ts`);
		writeFileSync(
			script,
			`import { runTool } from ${JSON.stringify(shared)};
process.on("beforeExit", () => process.exit(64));
runTool(async () => { ${body} });`,
		);
		return Bun.spawnSync([process.execPath, script], { cwd: dir }).exitCode;
	}

	test("0 when the tool finishes, 1 on an error, 130 on Ctrl+C", () => {
		expect(exitCodeOf("")).toBe(0);
		expect(exitCodeOf(`throw new Error("no");`)).toBe(1);
		expect(
			exitCodeOf(
				`const e = new Error("x"); e.name = "ExitPromptError"; throw e;`,
			),
		).toBe(130);
	});
});
