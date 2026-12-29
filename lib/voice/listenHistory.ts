import type { Channel } from "discord.js";
import { voiceChannelOf } from "./native";
import type { CustomAudioPlayer, Resource } from "../custom";
import { logger } from "../log/logger";
import { allows } from "../privacyChoices";
import { dropRecords, iso, ms, putRecords, readRecordFile, type RecordStore, type Row, writeRecordFile } from "../records";
import { getYouTubeVideoId } from "../youtube";
import type { ListenEvent } from "./radioPlan";

const log = logger("data");

/**
 * What each guild, and each member, has listened to: what radio mode learns
 * from. Kept in the database's Listen table (lib/records.ts), and in
 * data/listenHistory.json until the files are left.
 *
 * A play is written to the guild's list, which names nobody. It is also
 * written to the list of each person in the voice channel who has not turned
 * listen history off with `/privacy` (it is on by default), so their taste
 * follows them from one server to the next.
 */

/** The most kept per guild or member; the oldest go first. */
export const MAX_EVENTS = 400;
const WRITE_DELAY_MS = 5_000;

interface HistoryFile {
	guilds: Record<string, ListenEvent[]>;
	users: Record<string, ListenEvent[]>;
}

let file = `${process.cwd()}/data/listenHistory.json`;
let data: HistoryFile | null = null;
let lost = false;
let writeTimer: ReturnType<typeof setTimeout> | null = null;

/** Point the store at another file, for tests. Drops what was loaded. */
export function useHistoryFile(path: string) {
	file = path;
	data = null;
	lost = false;
	if (writeTimer) clearTimeout(writeTimer);
	writeTimer = null;
}

function load(): HistoryFile {
	if (data) return data;
	const saved = readRecordFile<HistoryFile>(file);
	data = saved.value ?? { guilds: {}, users: {} };
	lost = saved.lost;
	data.guilds ??= {};
	data.users ??= {};
	return data;
}

type Whose = keyof HistoryFile;

const toRow = (whose: Whose, id: string, event: ListenEvent): Row => ({
	id: `${whose === "guilds" ? "g" : "u"}:${id}:${event.at}:${event.id}`,
	guildId: whose === "guilds" ? id : null,
	userId: whose === "users" ? id : null,
	videoId: event.id,
	title: event.title ?? "",
	channel: event.channel ?? "",
	at: iso(event.at),
	skipped: event.skipped === true,
	radio: event.radio === true,
});

function fromRows(rows: Row[]): HistoryFile {
	const history: HistoryFile = { guilds: {}, users: {} };
	for (const row of rows) {
		const list = row.guildId ? history.guilds : history.users;
		(list[(row.guildId ?? row.userId) as string] ??= []).push({
			id: row.videoId as string,
			title: row.title as string,
			channel: row.channel as string,
			at: ms(row.at),
			...(row.skipped ? { skipped: true } : {}),
			...(row.radio ? { radio: true } : {}),
		});
	}
	for (const list of Object.values(history)) {
		for (const events of Object.values(list) as ListenEvent[][]) events.sort((a, b) => a.at - b.at);
	}
	return history;
}

const WHOSE: Whose[] = ["guilds", "users"];

export const listenRecords: RecordStore = {
	table: "listen",
	rows: () =>
		WHOSE.flatMap((whose) =>
			Object.entries(load()[whose]).flatMap(([id, events]) => events.map((event) => toRow(whose, id, event))),
		),
	lost: () => (load(), lost),
	restore(rows) {
		lost = false;
		if (!rows.length) return;
		const store = load();
		const old = fromRows(rows);
		for (const whose of WHOSE) {
			for (const [id, events] of Object.entries(old[whose])) {
				store[whose][id] = [...events, ...(store[whose][id] ?? [])].slice(-MAX_EVENTS);
			}
		}
		flushHistory();
	},
	replace(rows) {
		data = fromRows(rows);
	},
	files: () => [file],
};

/** Write now rather than in a few seconds. */
export function flushHistory() {
	if (writeTimer) clearTimeout(writeTimer);
	writeTimer = null;
	if (!data) return;
	try {
		writeRecordFile(file, data);
	} catch (error) {
		log.warn("Failed to save listen history", { error });
	}
}

function scheduleWrite() {
	if (writeTimer) return;
	writeTimer = setTimeout(flushHistory, WRITE_DELAY_MS);
	writeTimer.unref?.();
}

function append(whose: Whose, id: string, event: ListenEvent) {
	const events = (load()[whose][id] ??= []);
	events.push(event);
	putRecords("listen", [toRow(whose, id, event)]);
	if (events.length <= MAX_EVENTS) return;
	const gone = events.splice(0, events.length - MAX_EVENTS);
	dropRecords("listen", { id: { in: gone.map((old) => toRow(whose, id, old).id) } });
}

/** What is playing in each guild, to tell a skip from a listen. */
const current = new Map<
	string,
	{ id: string; at: number; durationSec: number; listeners: string[] }
>();
/** Tracks each bot's radio queued, by the player's `voiceKey` and video id, until they start. */
const radioPicks = new Map<string, Set<string>>();

/** Note that the radio queued this, so its play counts as the radio's. */
export function markRadioPick(key: string, url: string) {
	const id = getYouTubeVideoId(url);
	if (!id) return;
	const picks = radioPicks.get(key) ?? new Set<string>();
	picks.add(id);
	radioPicks.set(key, picks);
}

/** The queue was cleared: what the radio had queued is gone with it. */
export function clearRadioPicks(key: string) {
	radioPicks.delete(key);
}

/** Whether a track the radio queued is still waiting in this bot's queue. */
export function isRadioPick(key: string, url: string) {
	const id = getYouTubeVideoId(url);
	return !!id && !!radioPicks.get(key)?.has(id);
}

/**
 * A track started: write it to the guild, and to each listener who allows it.
 * `playing` names the bot that plays it (the player's `voiceKey`): the main
 * bot and each helper play their own song in a server at once.
 */
export function recordListen(
	guildId: string,
	listeners: string[],
	track: { url: string; title: string; channel: string; durationSec: number },
	now = Date.now(),
	playing = guildId,
) {
	const id = getYouTubeVideoId(track.url);
	if (!id) return;
	listeners = listeners.filter((user) => allows(user, "listenHistory"));
	const picks = radioPicks.get(playing);
	const event: ListenEvent = {
		id,
		title: track.title,
		channel: track.channel,
		at: now,
	};
	if (picks?.delete(id)) event.radio = true;
	append("guilds", guildId, event);
	for (const user of listeners) append("users", user, { ...event });
	current.set(playing, { id, at: now, durationSec: track.durationSec, listeners });
	scheduleWrite();
}

/**
 * A track was skipped, on the main bot (`guildId`) or a helper (the player's
 * `voiceKey`). Counted against it only if it was skipped early: before
 * halfway, or before 30 seconds when its length is unknown.
 */
export function recordSkip(guildId: string, now = Date.now(), key = guildId) {
	const playing = current.get(key);
	if (!playing) return false;
	current.delete(key);
	const heardSec = (now - playing.at) / 1000;
	const limit = playing.durationSec > 0 ? playing.durationSec / 2 : 30;
	if (heardSec >= limit) return false;
	const store = load();
	const mark = (whose: Whose, id: string) => {
		const event = store[whose][id]?.findLast(
			(e) => e.id === playing.id && e.at === playing.at,
		);
		if (!event) return;
		event.skipped = true;
		putRecords("listen", [toRow(whose, id, event)]);
	};
	mark("guilds", guildId);
	for (const user of playing.listeners) mark("users", user);
	scheduleWrite();
	return true;
}

/** The titles of the songs played in any guild, by video id. Says nothing of where, or by whom. */
export function titlesPlayed(): Map<string, string> {
	const titles = new Map<string, string>();
	for (const events of Object.values(load().guilds)) {
		for (const { id, title } of events) if (title) titles.set(id, title);
	}
	return titles;
}

/**
 * The history the radio learns from, oldest first: what the people listening
 * now have heard anywhere, and what has been played in this guild. A play
 * found in both counts once.
 */
export function historyFor(guildId: string, listeners: string[]): ListenEvent[] {
	const store = load();
	const seen = new Set<string>();
	const merged: ListenEvent[] = [];
	const add = (events: ListenEvent[] | undefined) => {
		for (const event of events ?? []) {
			const key = `${event.id}:${event.at}`;
			if (seen.has(key)) continue;
			seen.add(key);
			merged.push(event);
		}
	};
	for (const user of listeners) {
		if (allows(user, "listenHistory")) add(store.users[user]);
	}
	add(store.guilds[guildId]);
	return merged.sort((a, b) => a.at - b.at);
}

/** What is kept under this person's name, oldest first. */
export function listensOf(userId: string): ListenEvent[] {
	return load().users[userId] ?? [];
}

/**
 * Delete everything kept under this person's name. The servers' own lists,
 * which name nobody, are left. Returns how many plays were deleted.
 */
export function forgetListens(userId: string) {
	const store = load();
	const count = store.users[userId]?.length ?? 0;
	// Asked of the database too, even if none are known here: it may not have been read yet
	dropRecords("listen", { userId }, true);
	if (!(userId in store.users)) return 0;
	delete store.users[userId];
	for (const playing of current.values()) {
		playing.listeners = playing.listeners.filter((user) => user !== userId);
	}
	flushHistory();
	return count;
}

/** The guild's own history, oldest first. */
export function guildHistory(guildId: string): ListenEvent[] {
	return load().guilds[guildId] ?? [];
}

/**
 * The people, not bots, in the voice channel this player plays in: the main
 * bot's, or for a helper's player the helper's own.
 */
export function listenersOf(player: Pick<CustomAudioPlayer, "channel" | "helper" | "guildId" | "voiceKey"> | null | undefined): string[] {
	const channel: Channel | null = player?.channel ?? null;
	if (!channel || !("guild" in channel) || !channel.guild) return [];
	const { guild } = channel;
	// A helper's voice state is known from the gateway even if its member is not cached
	const seen = player?.helper
		? guild.voiceStates.cache.get(player.helper.userId)?.channel
		: guild.members.me?.voice.channel;
	// Just joined: the bridge knows the channel before the gateway says so
	const joining = seen || !player ? null : guild.channels?.cache.get(voiceChannelOf(player) ?? "");
	const voice = seen ?? (joining?.isVoiceBased() ? joining : null);
	if (!voice) return [];
	return [...voice.members.filter((member) => !member.user.bot).keys()];
}

/** Called as a queue starts a track. Only queue 1 counts: the rest are mixed in. */
export function noteTrackStart(player: CustomAudioPlayer, resource: Resource) {
	if (player.queueId !== 1) return;
	// A track picked up again after a cut-in was already counted when it began,
	// but a skip from here on is a skip of it, not of the cut-in
	if (resource.resumed) {
		const id = getYouTubeVideoId(resource.url);
		const began = id && guildHistory(player.guildId).findLast((e) => e.id === id);
		if (!id || !began) {
			current.delete(player.voiceKey);
			return;
		}
		current.set(player.voiceKey, {
			id,
			at: began.at,
			durationSec: resource.details?.durationInSec ?? 0,
			listeners: listenersOf(player).filter((user) => allows(user, "listenHistory")),
		});
		return;
	}
	try {
		recordListen(
			player.guildId,
			listenersOf(player),
			{
				url: resource.url,
				title: resource.title,
				channel: resource.channel?.name ?? "",
				durationSec: resource.details?.durationInSec ?? 0,
			},
			Date.now(),
			player.voiceKey,
		);
	} catch (error) {
		log.warn("Failed to record a listen", { error });
	}
}

// A restart should not lose the last few seconds of listens
// ("exit", not "beforeExit": the bot leaves through process.exit, which skips it)
process.once("exit", flushHistory);
