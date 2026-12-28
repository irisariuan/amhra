import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { escapeMarkdown, type Client } from "discord.js";
import { Language } from "./interaction";
import { languageText, parseLocale } from "./language";
import { logger } from "./log/logger";
import { LOG_KEEP_MS, withEntry, type LogEntry, type LogKind } from "./moderationPlan";
import { dropRecords, filesInUse, iso, ms, putRecords, readRecordFile, type RecordStore, type Row, writeRecordFile } from "./records";
import { serverValue } from "./serverSetting";

const log = logger("data");

/**
 * The moderation log: what was banned, blocked, refused, skipped or capped in
 * each server, kept 30 days for the dashboard, and posted in the server's
 * log channel when it chose one (the modLogChannel setting).
 *
 * In the database's ModLogEntry table (lib/records.ts), and, until the files
 * are left, one file per server under data/modLog/, so a busy server does not rewrite
 * every other server's log on each entry. Writes are put off a moment and
 * made together.
 */
let dir = join(process.cwd(), "data", "modLog");
const loaded = new Map<string, LogEntry[]>();
const dirty = new Set<string>();
/** Servers whose file was not there or could not be read. */
const lost = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let discord: Client | null = null;

/** Keep the log in another folder from now on, for tests. */
export function useModLogDir(path: string) {
	flushModLog();
	dir = path;
	loaded.clear();
	lost.clear();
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
		const saved = readRecordFile<LogEntry[]>(fileOf(guildId));
		if (saved.lost) lost.add(guildId);
		entries = saved.value ?? [];
		loaded.set(guildId, entries);
	}
	return entries;
}

const toRow = (guildId: string, { id, at, kind, userId, ...details }: LogEntry): Row => ({
	id,
	guildId,
	at: iso(at),
	kind,
	userId: userId ?? null,
	details,
});

function fromRows(rows: Row[]) {
	const guilds = new Map<string, LogEntry[]>();
	for (const { id, guildId, at, kind, userId, details } of rows) {
		const entry = { id, at: ms(at), kind, ...(userId ? { userId } : {}), ...(details as object) } as LogEntry;
		guilds.set(guildId as string, [...(guilds.get(guildId as string) ?? []), entry]);
	}
	for (const entries of guilds.values()) entries.sort((a, b) => a.at - b.at);
	return guilds;
}

export const modLogRecords: RecordStore = {
	table: "modLogEntry",
	rows: () => everyGuild().flatMap((guildId) => entriesOf(guildId).map((entry) => toRow(guildId, entry))),
	lost: (row) => (entriesOf(row.guildId as string), lost.has(row.guildId as string)),
	restore(rows) {
		lost.clear();
		for (const [guildId, entries] of fromRows(rows)) {
			loaded.set(guildId, [...entries, ...entriesOf(guildId)]);
			dirty.add(guildId);
		}
		flushModLog();
	},
	replace(rows) {
		loaded.clear();
		for (const [guildId, entries] of fromRows(rows)) loaded.set(guildId, entries);
	},
	removeFiles: () => rmSync(dir, { recursive: true, force: true }),
};

/** Keep `after` as a server's log in place of `before`, telling the database what went. */
function keep(guildId: string, before: LogEntry[], after: LogEntry[]) {
	loaded.set(guildId, after);
	dirty.add(guildId);
	const ids = new Set(after.map((entry) => entry.id));
	const gone = before.filter((entry) => !ids.has(entry.id)).map((entry) => entry.id);
	if (gone.length) dropRecords("modLogEntry", { id: { in: gone } });
}

/** Write every log changed since the last write. */
export function flushModLog() {
	if (flushTimer) clearTimeout(flushTimer);
	flushTimer = null;
	if (!dirty.size) return;
	for (const guildId of dirty) writeRecordFile(fileOf(guildId), loaded.get(guildId) ?? []);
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
		const before = entriesOf(guildId);
		keep(guildId, before, withEntry(before, entry, now));
		putRecords("modLogEntry", [toRow(guildId, entry)]);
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
		if (filesInUse() && existsSync(dir)) {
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
	// Asked of the database too, even if none are known here: it may not have been read yet
	dropRecords("modLogEntry", { userId }, true);
	for (const guildId of everyGuild()) {
		const entries = entriesOf(guildId);
		const kept = entries.filter((entry) => entry.userId !== userId);
		if (kept.length === entries.length) continue;
		count += entries.length - kept.length;
		keep(guildId, entries, kept);
	}
	if (count) flushModLog();
	return count;
}

/** Delete entries past their 30 days in every server, also where nothing new is noted. */
export function pruneModLog(now = Date.now()) {
	for (const guildId of everyGuild()) {
		const entries = entriesOf(guildId);
		const kept = entries.filter((entry) => now - entry.at < LOG_KEEP_MS);
		if (kept.length < entries.length) keep(guildId, entries, kept);
	}
	flushModLog();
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
