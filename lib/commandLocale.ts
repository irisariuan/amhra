import {
	ApplicationCommandType,
	type RESTPostAPIChatInputApplicationCommandsJSONBody,
	type RESTPostAPIContextMenuApplicationCommandsJSONBody,
} from "discord.js";

/**
 * How a command is shown in one language: its name and description, its
 * options (and subcommands) by their English name, and the names of its
 * choices by their value. Kept under `commands` in data/lang/*.json; a
 * right-click (context menu) command is keyed `#name` there.
 */
export interface CommandLocale {
	name?: string;
	description?: string;
	options?: Record<string, CommandLocale>;
	/** A choice's shown name, by the choice's value */
	choices?: Record<string, string>;
}

export type CommandJson =
	| RESTPostAPIChatInputApplicationCommandsJSONBody
	| RESTPostAPIContextMenuApplicationCommandsJSONBody;

/** The part of a command or option this file reads and writes. */
interface Localizable {
	name: string;
	description?: string;
	name_localizations?: Record<string, string | null> | null;
	description_localizations?: Record<string, string | null> | null;
	options?: Localizable[];
	choices?: {
		name: string;
		value: string | number;
		name_localizations?: Record<string, string | null> | null;
	}[];
}

/** The `commands` key a command's translations sit under. */
export function commandKey(command: CommandJson) {
	const isContext =
		command.type === ApplicationCommandType.User ||
		command.type === ApplicationCommandType.Message;
	return isContext ? `#${command.name}` : command.name;
}

function apply(target: Localizable, locale: CommandLocale, discordLocale: string, hasDescription: boolean) {
	if (locale.name) {
		target.name_localizations ??= {};
		target.name_localizations[discordLocale] = locale.name;
	}
	if (hasDescription && locale.description) {
		target.description_localizations ??= {};
		target.description_localizations[discordLocale] = locale.description;
	}
	for (const choice of target.choices ?? []) {
		const name = locale.choices?.[String(choice.value)];
		if (!name) continue;
		choice.name_localizations ??= {};
		choice.name_localizations[discordLocale] = name;
	}
	for (const option of target.options ?? []) {
		const child = locale.options?.[option.name];
		if (child) apply(option, child, discordLocale, true);
	}
}

/**
 * Puts one language's names and descriptions on a command, at every depth:
 * subcommand groups, subcommands, options and choices. Right-click commands
 * take only a name, as Discord gives them no description.
 */
export function localizeCommand(
	command: CommandJson,
	locale: CommandLocale | null | undefined,
	discordLocale: string,
) {
	if (!locale) return;
	const hasDescription = command.type === undefined || command.type === ApplicationCommandType.ChatInput;
	apply(command as unknown as Localizable, locale, discordLocale, hasDescription);
}

/** Discord's rule for slash command and option names, per locale. */
export const SLASH_NAME = /^[-_\p{L}\p{N}\p{sc=Deva}\p{sc=Thai}]{1,32}$/u;

/**
 * What is missing or not allowed in one language's translations of a command,
 * as readable lines; none when it is complete. Used by the test, so a new
 * command or option without translations fails CI rather than showing up in
 * English.
 */
export function localeProblems(command: CommandJson, locale: CommandLocale | null | undefined) {
	const problems: string[] = [];
	const isSlash = command.type === undefined || command.type === ApplicationCommandType.ChatInput;
	const check = (target: Localizable, entry: CommandLocale | undefined, path: string, hasDescription: boolean) => {
		if (!entry) return problems.push(`${path}: not translated`);
		if (!entry.name) problems.push(`${path}: no name`);
		else if (isSlash && (!SLASH_NAME.test(entry.name) || entry.name !== entry.name.toLowerCase()))
			problems.push(`${path}: "${entry.name}" is not a name Discord allows`);
		else if (!isSlash && entry.name.length > 32) problems.push(`${path}: name over 32 characters`);
		if (hasDescription) {
			if (!entry.description) problems.push(`${path}: no description`);
			else if (entry.description.length > 100) problems.push(`${path}: description over 100 characters`);
		}
		for (const choice of target.choices ?? []) {
			const name = entry.choices?.[String(choice.value)];
			if (!name) problems.push(`${path} choice ${choice.value}: not translated`);
			else if (name.length > 100) problems.push(`${path} choice ${choice.value}: over 100 characters`);
		}
		const seen = new Set<string>();
		for (const option of target.options ?? []) {
			const child = entry.options?.[option.name];
			check(option, child, `${path} ${option.name}`, true);
			if (child?.name) {
				if (seen.has(child.name)) problems.push(`${path}: two options named "${child.name}"`);
				seen.add(child.name);
			}
		}
	};
	check(command as unknown as Localizable, locale ?? undefined, `/${command.name}`, isSlash);
	return problems;
}
