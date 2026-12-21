import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "discord.js";
import { Language } from "./interaction";
import { languageText, parseLocale } from "./language";
import { globalApp } from "./misc";
import { LOG_KEEP_MS, withEntry, type LogEntry, type LogKind } from "./moderationPlan";
import { serverValue } from "./serverSetting";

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
			globalApp.warn(`Could not read the moderation log of ${guildId}: ${error}`);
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
		flushTimer ??= setTimeout(() => {
			try {
				flushModLog();
			} catch (error) {
				globalApp.warn(`Could not write the moderation log: ${error}`);
			}
		}, 1000);
		post(guildId, entry);
	} catch (error) {
		globalApp.warn(`Could not note a moderation event: ${error}`);
	}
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
	if (entry.title) parts.push(entry.url ? `[${entry.title}](<${entry.url}>)` : entry.title);
	if (entry.userId) parts.push(`<@${entry.userId}>`);
	if (entry.by) parts.push(languageText("modlog_by", language, { by: entry.by }));
	let line = parts.join(" · ");
	if (entry.detail) line += `\n-# ${entry.detail}`;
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
		.catch((error) => globalApp.warn(`Could not post to the moderation log channel: ${error}`));
}
