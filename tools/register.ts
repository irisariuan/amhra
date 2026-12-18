import { REST, Routes, type SlashCommandBuilder } from "discord.js";
import { requireSecret } from "../lib/secrets";
import { readSetting } from "../lib/setting";
import { select } from "@inquirer/prompts";
import { loadCommandsJson } from "../lib/core";
import { languageCommand, parseLanguageToLocale } from "../lib/language";
import { commandKey, localizeCommand, type CommandJson } from "../lib/commandLocale";
import { Language } from "../lib/interaction";

const setting = readSetting();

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

(async () => {
	const commands = await loadCommandsJson<SlashCommandBuilder>("slash");
	const contextCommands = await loadCommandsJson("context");
	for (const command of commands) {
		loadLocale(command);
	}
	for (const command of contextCommands) {
		loadLocale(command);
	}

	console.log(`Loaded commands ${commands.map((c) => c.name).join(", ")}`);
	console.log(
		`Loaded context commands ${contextCommands.map((c) => c.name).join(", ")}`,
	);
	const result = await select({
		choices: [
			{ name: "Production", value: "prod" },
			{ name: "Development", value: "dev" },
		],
		message: "Mode",
	});
	const token = requireSecret(result === "prod" ? "TOKEN" : "TESTING_TOKEN");
	const clientId =
		result === "prod" ? setting.CLIENT_ID : setting.TEST_CLIENT_ID;

	const rest = new REST({ version: "9" }).setToken(token);
	try {
		console.log("Started refreshing application (/) commands.");

		await rest.put(Routes.applicationCommands(clientId), {
			body: [...commands, ...contextCommands],
		});

		console.log("Successfully reloaded application (/) commands.");
	} catch (error) {
		console.error(error);
	}
})();
