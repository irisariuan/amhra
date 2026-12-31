import type { Account } from "@prisma/client";
import type { Express, Request, Response } from "express";
import type { CustomClient } from "../custom";
import { hasAnyAdminFlag, hasPermission, Permission } from "../db/account";
import type { LogEntry } from "../log/entry";
import { logger, onLog, recentLog } from "../log/logger";
import { logCounts } from "../log/search";
import { learnPlaying, learnWatched, ownSongInfo, shownSongInfo } from "../songInfo";
import { queueAt } from "../voice/core";
import { keyOf } from "../voice/native";
import { cachedVideoDetails } from "../youtube";
import { publicSchedules } from "../voice/schedule";
import { authenticate } from "./auth";
import { botsBeside } from "./helperRoutes";
import { lookAt, oldType, parseTopics, type PlayerLook, playerChanged, type Topic, topicName } from "./live";
import { canOpenPlayer, discordIdOf, hidesFrom } from "./playerAccess";
import type { PlayerRef } from "./playerPlan";
import { parseLines } from "./logQuery";
import { collectStatus } from "./status";

/**
 * GET /api/stream: one connection a dashboard page holds open, on which the
 * bot tells it what changed (server-sent events), in place of the page asking
 * every few seconds.
 *
 *     ?topics=player:<player id>,logs,status&lines=100
 *
 * A player's id is its server's, and `.<helper id>` after it for a helper bot's.
 * Every message is `{ topic, data }`:
 *   - `player:<id>`: the whole of GET /api/song/get/<id>, when it changed
 *   - `status`: the whole of GET /api/admin/status, every few seconds
 *   - `logs`: `{ all: [...] }` first, then `{ add: [...] }`; a line with an id
 *     already sent takes that one's place (it was counted up). With `lines`,
 *     `all` is only the newest so many, and `next` is what GET /api/log takes
 *     as `before` for the ones before them. `counts` is about all in memory
 *   - `ping`: nothing new, but still here
 *
 * The bot looks at each player once however many pages watch it, and at none
 * nobody watches. The rules for what is news are in live.ts.
 */

const log = logger("dashboard");

const PLAYER_LOOK_MS = 500;
const STATUS_LOOK_MS = 5_000;
const LOG_BATCH_MS = 250;
/** Under the minute or so after which proxies drop a silent connection. */
const PING_MS = 15_000;
/** How soon a sign-out or a lost permission ends a connection already open. */
const RECHECK_MS = 60_000;
/** The same where a player is watched, as leaving its voice channel ends that right. */
const PLAYER_RECHECK_MS = 10_000;
/** Pages one account may have open at once. */
const MAX_PER_ACCOUNT = 20;
/** A page this far behind is let go; it connects again and starts afresh. */
const MAX_UNSENT_BYTES = 4 * 1024 * 1024;

interface Page {
	res: Response;
	accountId: string;
	/** How many lines of the log it begins with; null for all */
	lines: number | null;
	/** Which channels Discord hides from them */
	hides: Hides;
	/** Their Discord user id, when it is known: songs they linked themselves are shown their way */
	person: string | null;
}

type Hides = (guildId: string, channelId: string) => boolean;

/** A topic someone watches, and how it is kept up. */
interface Watch {
	pages: Set<Page>;
	/** Sends a page that just came everything there is */
	greet(page: Page): void | Promise<void>;
	/** Looks for news now */
	look(): void | Promise<void>;
	stop(): void;
}

const watches = new Map<string, Watch>();
const pages = new Set<Page>();

function send(page: Page, text: string) {
	if (page.res.writableEnded || page.res.destroyed) return;
	if (page.res.writableLength > MAX_UNSENT_BYTES) {
		page.res.destroy();
		return;
	}
	page.res.write(text);
}

const message = (topic: string, data: unknown) => `data: ${JSON.stringify({ topic, data })}\n\n`;

type PlayerData = NonNullable<ReturnType<typeof playerData>>;

/** What a person linked or reported themselves of the songs that a player shows (lib/songLinks.ts), where it is not what everyone sees. */
function ownSongs(data: PlayerData, person: string | null) {
	if (!person) return {};
	const [songInfo, nextSongInfo] = [data.song?.link, data.nextLink].map((url) => ownSongInfo(url, person));
	return { ...(songInfo === undefined ? {} : { songInfo }), ...(nextSongInfo === undefined ? {} : { nextSongInfo }) };
}

/** A player as one person sees it: without the bots beside it in channels Discord hides from them, and with the songs as they linked them. */
export function playerDataFor(data: PlayerData | null, guildId: string, hides: Hides, person: string | null = null): PlayerData | null {
	return data && { ...data, ...ownSongs(data, person), helpers: data.helpers.filter(({ channelId }) => !hides(guildId, channelId)) };
}

/**
 * What there is to show of the song that plays next, for the page to have its
 * covers ready. Looked up while somebody watches, once the video's title is
 * known: right after the start of the song before, or when the page lists it.
 */
function nextSongInfo(url: string | undefined) {
	const video = url ? cachedVideoDetails(url) : null;
	if (video) void learnPlaying({ id: video.id, title: video.title, channel: video.channel?.name, durationInSec: video.durationInSec }, false);
	return shownSongInfo(url);
}

/** A bot's player with every bot beside it, or null without one: playerDataFor it before it goes out. */
export function playerData(client: CustomClient, ref: PlayerRef) {
	const player = queueAt(client, keyOf(ref));
	const data = player?.getData();
	learnWatched(data?.song?.link);
	return data ? { ...data, songInfo: shownSongInfo(data.song?.link), nextSongInfo: nextSongInfo(player?.upNext?.url), nextLink: player?.upNext?.url, schedules: publicSchedules(keyOf(ref)), helpers: botsBeside(client, ref) } : null;
}

/** A log line as the dashboard gets it: with its server's name, and the type older dashboards read. */
export function servedEntry(client: CustomClient, entry: LogEntry) {
	const guildName = entry.guildId ? client.guilds.cache.get(entry.guildId)?.name : undefined;
	return { ...entry, type: oldType(entry), ...(guildName ? { guildName } : {}) };
}

function watchPlayer(client: CustomClient, ref: PlayerRef): Watch {
	const name = topicName({ kind: "player", ...ref });
	const watching = new Set<Page>();
	let last: PlayerLook | null = null;
	const look = () => {
		const data = playerData(client, ref);
		// What only some of them see is news too
		const own = data && [...new Set([...watching].map((page) => page.person))].map((person) => ownSongs(data, person)).filter((songs) => Object.keys(songs).length);
		const seen = data && { ...data, own };
		const now = lookAt(seen, Date.now());
		if (last && !playerChanged(last, now)) return;
		last = now;
		for (const page of watching) send(page, message(name, playerDataFor(data, ref.guildId, page.hides, page.person)));
	};
	const timer = setInterval(() => {
		try {
			look();
		} catch (error) {
			log.error("Could not read a player for the dashboard", { guild: ref.guildId, error });
		}
	}, PLAYER_LOOK_MS);
	return {
		pages: watching,
		greet: (page) => {
			// So the others, and the next look, start from what this page is told
			look();
			send(page, message(name, playerDataFor(playerData(client, ref), ref.guildId, page.hides, page.person)));
		},
		look,
		stop: () => clearInterval(timer),
	};
}

function watchStatus(client: CustomClient): Watch {
	const watching = new Set<Page>();
	let busy = false;
	const look = async () => {
		if (busy) return;
		busy = true;
		try {
			const text = message("status", await collectStatus(client));
			for (const page of watching) send(page, text);
		} catch (error) {
			log.error("Could not collect the status", { error });
		} finally {
			busy = false;
		}
	};
	const timer = setInterval(look, STATUS_LOOK_MS);
	return {
		pages: watching,
		greet: async (page) => {
			try {
				send(page, message("status", await collectStatus(client)));
			} catch (error) {
				log.error("Could not collect the status", { error });
			}
		},
		look,
		stop: () => clearInterval(timer),
	};
}

function watchLogs(client: CustomClient): Watch {
	const watching = new Set<Page>();
	let waiting = new Map<number, LogEntry>();
	let timer: NodeJS.Timeout | null = null;
	const look = () => {
		if (timer) clearTimeout(timer);
		timer = null;
		if (!waiting.size) return;
		const add = [...waiting.values()].map((entry) => servedEntry(client, entry));
		waiting = new Map();
		const text = message("logs", { add, counts: logCounts() });
		for (const page of watching) send(page, text);
	};
	const stopHearing = onLog((entry) => {
		waiting.set(entry.id, entry);
		timer ??= setTimeout(look, LOG_BATCH_MS);
	});
	return {
		pages: watching,
		greet: (page) => {
			const lines = page.lines === null ? recentLog() : recentLog().slice(-page.lines);
			const all = lines.map((entry) => servedEntry(client, entry));
			// Older ones may be in the files, which is only known once they are asked for
			send(page, message("logs", page.lines === null ? { all } : { all, next: lines[0]?.id ?? null, counts: logCounts() }));
		},
		look,
		stop: () => {
			stopHearing();
			if (timer) clearTimeout(timer);
		},
	};
}

function watchOf(client: CustomClient, topic: Topic) {
	const name = topicName(topic);
	let watch = watches.get(name);
	if (!watch) {
		watch =
			topic.kind === "player"
				? watchPlayer(client, topic)
				: topic.kind === "logs"
					? watchLogs(client)
					: watchStatus(client);
		watches.set(name, watch);
	}
	return watch;
}

/** Look at a player now: something was just done to it. */
export function nudgePlayer(ref: PlayerRef) {
	void watches.get(topicName({ kind: "player", ...ref }))?.look();
}

/** Look at every watched player now: a song was linked, which any of them may play. */
export function nudgePlayers() {
	for (const [name, watch] of watches) if (name.startsWith("player:")) void watch.look();
}

/** Whether an account may watch all of these: the same rules as the routes they stand in for. */
export async function mayWatch(client: CustomClient, account: Account, topics: readonly Topic[]) {
	for (const topic of topics) {
		if (topic.kind === "player") {
			if (!(await canOpenPlayer(client, account, topic))) return false;
		} else if (account.type !== "web") {
			return false;
		} else if (topic.kind === "logs" ? !hasPermission(account, Permission.Logs) : !hasAnyAdminFlag(account)) {
			return false;
		}
	}
	return true;
}

/** `rights` is who someone is and what they may watch; tests bring their own. */
export function registerStream(app: Express, client: CustomClient, rights = { authenticate, mayWatch, hidesFrom, discordIdOf }) {
	app.get("/api/stream", async (req: Request, res: Response) => {
		const topics = parseTopics(req.query.topics);
		if (!topics) return res.sendStatus(400);
		const account = await rights.authenticate(req);
		if (!account) return res.sendStatus(401);
		if (!(await rights.mayWatch(client, account, topics))) return res.sendStatus(403);
		const playersOf = topics.flatMap((topic) => (topic.kind === "player" ? [topic.guildId] : []));
		const [hides, person] = await Promise.all([rights.hidesFrom(client, account, playersOf), playersOf.length ? rights.discordIdOf(account) : null]);
		const open = [...pages].filter((page) => page.accountId === account.id).length;
		if (open >= MAX_PER_ACCOUNT) return res.sendStatus(429);
		// Gone while its rights were looked up: "close" has already been and will not come again
		if (res.destroyed) return;

		res.writeHead(200, {
			"content-type": "text/event-stream; charset=utf-8",
			// no-transform: a proxy that compresses would hold messages back
			"cache-control": "no-cache, no-transform",
			"x-accel-buffering": "no",
		});
		const page: Page = { res, accountId: account.id, lines: parseLines(req.query.lines), hides, person };
		pages.add(page);
		const ping = setInterval(() => send(page, message("ping", null)), PING_MS);
		const recheck = setInterval(async () => {
			try {
				const still = await rights.authenticate(req);
				if (!still || !(await rights.mayWatch(client, still, topics))) return void res.end();
				page.hides = await rights.hidesFrom(client, still, playersOf);
				if (playersOf.length) page.person = await rights.discordIdOf(still);
			} catch {
				// The database is away: asked again in a minute
			}
		}, topics.some((topic) => topic.kind === "player") ? PLAYER_RECHECK_MS : RECHECK_MS);
		const joined = topics.map((topic) => ({ name: topicName(topic), watch: watchOf(client, topic) }));
		res.on("close", () => {
			clearInterval(ping);
			clearInterval(recheck);
			pages.delete(page);
			for (const { name, watch } of joined) {
				watch.pages.delete(page);
				if (watch.pages.size) continue;
				watch.stop();
				if (watches.get(name) === watch) watches.delete(name);
			}
		});
		for (const { watch } of joined) {
			// Greeted before it joins, so what it is told next is newer
			void watch.greet(page);
			watch.pages.add(page);
		}
	});
}
