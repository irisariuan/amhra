import { describe, expect, test } from "bun:test";
import { ApplicationCommandOptionType, ApplicationCommandType } from "discord.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { commandKey, localeProblems, localizeCommand, type CommandJson, type CommandLocale } from "../lib/commandLocale";

/**
 * The commands as Discord is sent them. Loaded in a process of their own:
 * other test files replace modules the commands import (mock.module lasts
 * for the whole run), which would break or change them here. They reach the
 * database module, which only wants a URL to exist; nothing connects.
 */
function loadCommands(): CommandJson[] {
	const out = join(mkdtempSync(join(tmpdir(), "amhra-commands-")), "commands.json");
	const script = `
		await import("./test/preload.ts");
		const { loadCommandsJson } = await import("./lib/core.ts");
		const all = [...(await loadCommandsJson("slash")), ...(await loadCommandsJson("context"))];
		await Bun.write(process.env.COMMANDS_OUT, JSON.stringify(all));
		process.exit(0);
	`;
	const run = Bun.spawnSync([process.execPath, "-e", script], {
		cwd: process.cwd(),
		env: {
			...process.env,
			COMMANDS_OUT: out,
			DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test",
		},
	});
	try {
		return JSON.parse(readFileSync(out, "utf8"));
	} catch {
		throw new Error(`Could not load the commands:\n${run.stderr.toString()}`);
	} finally {
		rmSync(dirname(out), { recursive: true, force: true });
	}
}
const commands = loadCommands();

const TRANSLATED = ["ja", "ko", "zhTw"] as const;
const locales = (lang: string): Record<string, CommandLocale> =>
	JSON.parse(readFileSync(join(process.cwd(), "data", "lang", `${lang}.json`), "utf8")).commands;

describe("command translations", () => {
	for (const lang of TRANSLATED) {
		test(`${lang}: every command, option and choice is translated, as Discord allows`, () => {
			const table = locales(lang);
			const problems = commands.flatMap((command) => localeProblems(command, table[commandKey(command)]));
			expect(problems).toEqual([]);
		});
		test(`${lang}: no two commands share a name`, () => {
			const table = locales(lang);
			const seen = new Map<string, string>();
			const clashes: string[] = [];
			for (const command of commands) {
				const name = table[commandKey(command)]?.name;
				if (!name) continue;
				const kind = `${command.type ?? ApplicationCommandType.ChatInput}:${name}`;
				if (seen.has(kind)) clashes.push(`${seen.get(kind)} and ${command.name} are both "${name}"`);
				seen.set(kind, command.name);
			}
			expect(clashes).toEqual([]);
		});
		test(`${lang}: no translations left for commands that are gone`, () => {
			const keys = new Set(commands.map(commandKey));
			expect(Object.keys(locales(lang)).filter((key) => !keys.has(key))).toEqual([]);
		});
	}
});

describe("localizeCommand", () => {
	test("reaches subcommands, their options and choices", () => {
		const command = {
			name: "privacy",
			description: "Privacy",
			options: [
				{
					type: ApplicationCommandOptionType.Subcommand,
					name: "set",
					description: "Set",
					options: [
						{
							type: ApplicationCommandOptionType.String,
							name: "option",
							description: "Option",
							choices: [{ name: "Listen history", value: "listenHistory" }],
						},
					],
				},
			],
		} as unknown as CommandJson;
		localizeCommand(
			command,
			{
				name: "隱私",
				description: "隱私說明",
				options: {
					set: {
						name: "設定",
						description: "設定說明",
						options: { option: { name: "項目", description: "項目說明", choices: { listenHistory: "收聽紀錄" } } },
					},
				},
			},
			"zh-TW",
		);
		const json = command as unknown as {
			name_localizations: Record<string, string>;
			options: { name_localizations: Record<string, string>; options: { description_localizations: Record<string, string>; choices: { name_localizations: Record<string, string> }[] }[] }[];
		};
		expect(json.name_localizations["zh-TW"]).toBe("隱私");
		expect(json.options[0].name_localizations["zh-TW"]).toBe("設定");
		expect(json.options[0].options[0].description_localizations["zh-TW"]).toBe("項目說明");
		expect(json.options[0].options[0].choices[0].name_localizations["zh-TW"]).toBe("收聽紀錄");
	});
	test("gives a right-click command a name only", () => {
		const command = { name: "join", type: ApplicationCommandType.User } as CommandJson;
		localizeCommand(command, { name: "參加", description: "x" }, "zh-TW");
		expect(command.name_localizations).toEqual({ "zh-TW": "參加" });
		expect("description_localizations" in command).toBe(false);
	});
	test("keys right-click commands apart from slash commands", () => {
		expect(commandKey({ name: "join", type: ApplicationCommandType.User } as CommandJson)).toBe("#join");
		expect(commandKey({ name: "join", description: "j" } as CommandJson)).toBe("join");
	});
});
