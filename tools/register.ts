import { REST, Routes, type SlashCommandBuilder } from "discord.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { requireSecret } from "../lib/secrets";
import { readSetting } from "../lib/setting";
import { select } from "@inquirer/prompts";
import { loadCommandsJson } from "../lib/core";
import { languageCommand, parseLanguageToLocale } from "../lib/language";
import { commandKey, localizeCommand, type CommandJson } from "../lib/commandLocale";
import { Language } from "../lib/interaction";
import { isSnowflake, runTool } from "./shared";

/**
 * Registers the bot's slash and context-menu commands with Discord, replacing
 * the whole global set (commands no longer in commands/ are removed).
 *
 *   bun tools/register.ts               # asks which bot
 *   bun tools/register.ts --prod        # production bot (TOKEN, CLIENT_ID)
 *   bun tools/register.ts --dev         # development bot (TESTING_TOKEN, TEST_CLIENT_ID)
 *   bun tools/register.ts --dry-run     # list what would be sent, send nothing
 */

const USAGE =
	"Usage: bun tools/register.ts [--prod | --dev] [--dry-run]";

/**
 * Adds every language's command names, descriptions, option names and choice
 * names (data/lang/*.json, `commands`). English goes on as en-US, so en-US
 * users see en.json's text; other English locales see the commands' own.
 */
function loadLocale(command: CommandJson) {
	for (const lang of Object.values(Language)) {
		if (lang === Language.Unsupported) continue;
		const locale = languageCommand(commandKey(command), lang);
		if (!locale) {
			console.warn(`No ${lang} translation for ${commandKey(command)}`);
			continue;
		}
		localizeCommand(command, locale, parseLanguageToLocale(lang));
	}
}

runTool(async () => {
	const { values } = parseArgs({
		options: {
			prod: { type: "boolean", default: false },
			dev: { type: "boolean", default: false },
			"dry-run": { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	if (values.help) {
		console.log(USAGE);
		return;
	}
	if (values.prod && values.dev) throw new Error(`Pick one of --prod and --dev.\n${USAGE}`);

	// The commands read the settings as they load.
	if (!existsSync(join(process.cwd(), "data", "setting.json"))) {
		throw new Error(
			"No data/setting.json here. Run bun tools/setting.ts first, from the bot's folder.",
		);
	}

	const commands = await loadCommandsJson<SlashCommandBuilder>("slash");
	const contextCommands = await loadCommandsJson("context");
	for (const command of [...commands, ...contextCommands]) {
		loadLocale(command);
	}
	const body = [...commands, ...contextCommands];

	console.log(`Loaded commands ${commands.map((c) => c.name).join(", ")}`);
	console.log(
		`Loaded context commands ${contextCommands.map((c) => c.name).join(", ")}`,
	);
	if (values["dry-run"]) {
		console.log(`Dry run: ${body.length} commands would be sent; nothing was.`);
		return;
	}

	// Asked only when no flag says, and only where someone can answer.
	let mode: "prod" | "dev";
	if (values.prod) mode = "prod";
	else if (values.dev) mode = "dev";
	else if (process.stdin.isTTY) {
		mode = await select({
			choices: [
				{ name: "Production", value: "prod" as const },
				{ name: "Development", value: "dev" as const },
			],
			message: "Register for which bot?",
		});
	} else {
		throw new Error(`No terminal to ask in: pass --prod or --dev.\n${USAGE}`);
	}

	const setting = readSetting();
	const token = requireSecret(mode === "prod" ? "TOKEN" : "TESTING_TOKEN");
	const idName = mode === "prod" ? "CLIENT_ID" : "TEST_CLIENT_ID";
	const clientId = setting[idName];
	if (!clientId || !isSnowflake(clientId)) {
		throw new Error(
			`${idName} in data/setting.json is not a Discord application id. Run bun tools/setting.ts first.`,
		);
	}

	// The REST client's own API version (v10), not a pinned older one.
	const rest = new REST().setToken(token);
	console.log(`Registering ${body.length} commands for ${mode === "prod" ? "production" : "development"}...`);
	const registered = (await rest.put(Routes.applicationCommands(clientId), {
		body,
	})) as unknown[];
	console.log(`Registered ${registered.length} commands.`);
});
