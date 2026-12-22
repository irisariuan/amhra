import { readFileSync } from "node:fs";
import { Language } from "./interaction";
import { join } from "node:path";
import { Locale } from "discord.js";
import { logger } from "./log/logger";

export function reloadLanguages() {
	for (const lang of Object.values(Language)) {
		if (lang !== Language.Unsupported) {
			languages[lang] = loadLanguage(lang);
		}
	}
}

let languages = {
	en: loadLanguage(Language.English),
	ja: loadLanguage(Language.Japanese),
	zhTw: loadLanguage(Language.TraditionalChinese),
	ko: loadLanguage(Language.Korean),
	unsupported: null,
};

import type { CommandLocale } from "./commandLocale";

const log = logger("bot");
export type { CommandLocale } from "./commandLocale";

/** Commands said plainly enough to need no model; see lib/voice/quickMatch.ts. */
export interface VoicePatterns {
	name?: string[];
	polite?: string[];
	defer?: string[];
	deferStarts?: string[];
	commands?: Record<string, string[]>;
}

/** A language's plain phrasings of commands. */
export function languagePatterns(language: Language): VoicePatterns | undefined {
	const loaded = languages[language] as unknown as { voicePatterns?: VoicePatterns } | null;
	return loaded?.voicePatterns;
}

function loadLanguage(
	lang: Language,
): { commands: Record<string, CommandLocale> } & Record<
	string,
	string
> {
	return JSON.parse(
		readFileSync(
			join(process.cwd(), "data", "lang", `${lang}.json`),
			"utf8",
		),
	);
}

export function languageText(
	id: string,
	language: Language,
	replace?: Record<string, string | number>,
	fallback?: string,
) {
	const processedId = id.trim().toUpperCase();
	const base =
		languages[language]?.[processedId] ??
		languages[Language.English]?.[processedId];
	if (base) {
		if (replace) {
			let result = base;
			for (const [key, value] of Object.entries(replace)) {
				result = result.replaceAll(`{${key}}`, value.toString());
			}
			return result;
		}
		return base;
	}
	log.warn(`No text for label ${id}`)
	return fallback ?? id;
}

/**
 * Every wording of a label that has several: `{id}_1`, `{id}_2` and on, as
 * long as they go, in the language, or in English if it has none.
 */
export function languageVariants(
	id: string,
	language: Language,
	replace?: Record<string, string | number>,
) {
	const processedId = id.trim().toUpperCase();
	const count = (lang: Language) => {
		let n = 0;
		while (languages[lang]?.[`${processedId}_${n + 1}`] !== undefined) n++;
		return n;
	};
	const from = count(language) > 0 ? language : Language.English;
	const variants = Array.from({ length: count(from) }, (_, index) =>
		languageText(`${processedId}_${index + 1}`, from, replace),
	);
	if (!variants.length) log.warn(`No text for label ${id}`);
	return variants;
}

/** A command's translations, by its `commands` key (see lib/commandLocale.ts). */
export function languageCommand(key: string, language: Language): CommandLocale | null {
	return languages[language]?.commands?.[key] ?? null;
}

export function languageCommandName(
	name: string,
	language: Language,
	isContextCommand = false,
) {
	return (
		languages[language]?.commands[isContextCommand ? `#${name}` : name] ??
		null
	);
}

export function parseLanguageToLocale(language: Language): Locale {
	switch (language) {
		case Language.English:
			return Locale.EnglishUS;
		case Language.Japanese:
			return Locale.Japanese;
		case Language.TraditionalChinese:
			return Locale.ChineseTW;
		case Language.Korean:
			return Locale.Korean;
		default:
			return Locale.EnglishUS;
	}
}

export function parseLocale(locale: Locale): Language {
	if (locale.startsWith("en")) return Language.English;
	if (locale === Locale.ChineseTW) return Language.TraditionalChinese;
	if (locale === Locale.Japanese) return Language.Japanese;
	if (locale === Locale.Korean) return Language.Korean;
	return Language.Unsupported;
}
