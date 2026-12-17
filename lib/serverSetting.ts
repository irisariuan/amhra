import type { Locale } from "discord.js";
import { Language } from "./interaction";
import { parseLocale } from "./language";
import { GLOBAL_SERVER_ID, guildSetting } from "./guildSetting";
import {
	isLocked,
	resolveServerValue,
	type ServerSettingKey,
	type ServerValues,
} from "./serverSettingPlan";
import { readSetting, type Setting } from "./setting";

/**
 * The value a server runs with: its own choice, else what a web admin set for
 * every server, else setting.json's or the built-in one. Read where it is
 * used, every time, so a save from the dashboard applies without a restart.
 */
export function serverValue<K extends ServerSettingKey>(
	guildId: string,
	key: K,
	setting: Setting = readSetting(),
): ServerValues[K] {
	return resolveServerValue(
		key,
		guildSetting(GLOBAL_SERVER_ID),
		guildSetting(guildId),
		setting as unknown as Record<string, unknown>,
	);
}

/**
 * Whether a web admin locked a setting for this server, so that a member's
 * command (/loop, /radio, the dashboard's fades) may not change it either.
 */
export function serverLocked(guildId: string, key: ServerSettingKey) {
	return isLocked(key, guildSetting(GLOBAL_SERVER_ID), guildSetting(guildId));
}

/**
 * The language to answer a member in. Their own Discord language is their
 * choice and wins, as the most specific one; the server's is for members
 * whose language the bot has no texts in, and for everyone once it is locked.
 */
export function memberLanguage(locale: Locale, guildId: string | null): Language {
	const own = parseLocale(locale);
	if (!guildId) return own;
	const chosen = serverValue(guildId, "language") as Language | undefined;
	if (!chosen) return own;
	return own === Language.Unsupported || serverLocked(guildId, "language") ? chosen : own;
}
