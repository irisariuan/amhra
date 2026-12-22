import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { escapeMarkdown, type Client } from "discord.js";
import { Language } from "./interaction";
import { languageText, parseLocale } from "./language";
import { logger } from "./log/logger";
import { LOG_KEEP_MS, withEntry, type LogEntry, type LogKind } from "./moderationPlan";
import { serverValue } from "./serverSetting";

const log = logger("data");

/**
 * The moderation log: what was banned, blocked, refused, skipped or capped in
 * each server, kept 30 days for the dashboard, and posted in the server's
 * log channel when it chose one (the modLogChannel setting).
 *
 * One file per server under data/modLog/, so a busy server does not rewrite
 * every other server's log on each entry. Writes are put off a moment and
 * made together.
 */
let dir = join(process.cwd(), "data", "modLog");
const loaded = new Map<string, LogEntry[]>();
const dirty = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let discord: Client | null = null;

/** Keep the log in another folder from now on, for tests. */
export function useModLogDir(path: string) {
	flushModLog();
	dir = path;
	loaded.clear();
}

/** The client to post log lines with; until it is given, entries are only kept. */
export function bindModLog(client: Client) {
	discord = client;
}

const GUILD_ID = /^\d{5,25}$/;
const fileOf = (guildId: string) => join(dir, `${guildId}.json`);

function entriesOf(guildId: string): LogEntry[] {
	let entries = loaded.get(guildId);
	if (!entries) {
		try {
			entries = existsSync(fileOf(guildId)) ? (JSON.parse(readFileSync(fileOf(guildId), "utf8")) as LogEntry[]) : [];
		} catch (error) {
			log.warn("Could not read the moderation log", { guild: guildId, error });
			entries = [];
		}
		loaded.set(guildId, entries);
	}
	return entries;
}

/** Write every log changed since the last write. */
export function flushModLog() {
	if (flushTimer) clearTimeout(flushTimer);
	flushTimer = null;
	if (!dirty.size) return;
	mkdirSync(dir, { recursive: true });
	for (const guildId of dirty) {
		const file = fileOf(guildId);
		writeFileSync(`${file}.tmp`, JSON.stringify(loaded.get(guildId) ?? []));
		renameSync(`${file}.tmp`, file);
	}
	dirty.clear();
}

/** A server's log, newest first, within the 30 days it is kept. */
export function readModLog(guildId: string, now = Date.now()): LogEntry[] {
	if (!GUILD_ID.test(guildId)) return [];
	return entriesOf(guildId)
		.filter((entry) => now - entry.at < LOG_KEEP_MS)
		.toReversed();
}

/**
 * Note something in a server's log, and post it in the server's log channel.
 * Never throws: a log that cannot be written must not stop what it records.
 */
export function modLog(guildId: string | null | undefined, kind: LogKind, fields: Omit<LogEntry, "id" | "at" | "kind"> = {}) {
	if (!guildId || !GUILD_ID.test(guildId)) return;
	try {
		const now = Date.now();
		const entry: LogEntry = { id: randomUUID(), at: now, kind, ...fields };
		loaded.set(guildId, withEntry(entriesOf(guildId), entry, now));
		dirty.add(guildId);
		if (!flushTimer) {
			flushTimer = setTimeout(() => {
				try {
					flushModLog();
				} catch (error) {
					log.warn("Could not write the moderation log", { error });
				}
			}, 1000);
			// Not what keeps the process up: the exit hook below writes what is left
			flushTimer.unref?.();
		}
		post(guildId, entry);
	} catch (error) {
		log.warn("Could not note a moderation event", { error });
	}
}

// What was noted in the last second before the bot stops is still written
process.on("exit", () => {
	try {
		flushModLog();
	} catch {
		// Nothing more can be done on the way out
	}
});

/** How a dashboard account is named in the log: its name, or, with none, the start of its id. */
export function accountAuthor(account: { id: string; displayName: string | null } | null | undefined) {
	if (account?.displayName) return { by: account.displayName };
	return account ? { account: account.id.slice(0, 8) } : {};
}

/** Every server's log that is kept, by guild id: those read, and those only on disk. */
function everyGuild(): string[] {
	const ids = new Set(loaded.keys());
	try {
		if (existsSync(dir)) {
			for (const file of readdirSync(dir)) {
				const id = file.replace(/\.json$/, "");
				if (file.endsWith(".json") && GUILD_ID.test(id)) ids.add(id);
			}
		}
	} catch (error) {
		log.warn("Could not list the moderation logs", { error });
	}
	return [...ids];
}

/** The log entries about someone, in every server, for `/privacy export`. */
export function modLogOf(userId: string, now = Date.now()): (LogEntry & { guildId: string })[] {
	return everyGuild().flatMap((guildId) =>
		readModLog(guildId, now)
			.filter((entry) => entry.userId === userId)
			.map((entry) => ({ guildId, ...entry })),
	);
}

/** Delete the log entries about someone in every server, for `/privacy forget`; how many went. */
export function forgetModLog(userId: string): number {
	let count = 0;
	for (const guildId of everyGuild()) {
		const entries = entriesOf(guildId);
		const kept = entries.filter((entry) => entry.userId !== userId);
		if (kept.length === entries.length) continue;
		count += entries.length - kept.length;
		loaded.set(guildId, kept);
		dirty.add(guildId);
	}
	if (count) flushModLog();
	return count;
}

/** The language a server's own notices are in. */
export function guildLanguage(guildId: string): Language {
	const chosen = serverValue(guildId, "language") as Language | undefined;
	const guild = discord?.guilds.cache.get(guildId);
	const language = chosen ?? (guild ? parseLocale(guild.preferredLocale) : Language.English);
	return language === Language.Unsupported ? Language.English : language;
}

/** One log entry as a line for Discord. */
export function logLine(entry: LogEntry, language: Language): string {
	const parts = [`🛡️ **${languageText(`modlog_${entry.kind}`, language)}**`];
	if (entry.title) {
		// A title is anyone's text: it must not break out of the link, or format
		const title = escapeMarkdown(entry.title).replace(/[[\]]/g, "\\$&");
		parts.push(entry.url ? `[${title}](<${entry.url}>)` : title);
	}
	if (entry.userId) parts.push(`<@${entry.userId}>`);
	if (entry.by) parts.push(languageText("modlog_by", language, { by: escapeMarkdown(entry.by) }));
	else if (entry.account) parts.push(languageText("modlog_by_account", language, { id: entry.account }));
	// Words for the details are the server's language, not the log's
	const details = [
		entry.scope ? languageText(entry.scope === "global" ? "modlog_scope_global" : "modlog_scope_server", language) : "",
		entry.until === undefined
			? ""
			: entry.until === null
				? languageText("song_ban_forever", language)
				: languageText("song_ban_until", language, { time: `<t:${Math.floor(entry.until / 1000)}:f>` }),
		entry.detail ?? "",
	].filter(Boolean);
	let line = parts.join(" · ");
	if (details.length) line += `\n-# ${details.join(" · ")}`;
	return line.slice(0, 1900);
}

function post(guildId: string, entry: LogEntry) {
	const channelId = serverValue(guildId, "modLogChannel");
	if (!channelId || !discord) return;
	const channel = discord.channels.cache.get(channelId);
	// Only a channel of this server: a stored id is never trusted to point elsewhere
	if (!channel || !("guildId" in channel) || channel.guildId !== guildId || !channel.isSendable()) return;
	channel
		.send({ content: logLine(entry, guildLanguage(guildId)), allowedMentions: { parse: [] } })
		.catch((error) => log.warn("Could not post to the moderation log channel", { guild: guildId, error }));
}
