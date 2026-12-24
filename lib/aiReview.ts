import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { modLog, readModLog } from "./modLog";
import type { CustomAudioPlayer, Resource } from "./custom";
import { GLOBAL_SERVER_ID } from "./guildSetting";
import { languageText } from "./language";
import { logger } from "./log/logger";
import { readSetting } from "./setting";
import { settingStore } from "./settingStore";
import {
	DEFAULT_AHEAD,
	isFresh,
	MAX_RECENT,
	MAX_VERDICTS,
	overrideFor,
	parseTopic,
	parseVerdict,
	reviewPrompt,
	topicKey,
	topicPrompt,
	reviewsOn,
	rulesFor,
	switchedOn,
	verdictKey,
	withOverride,
	type AiOverride,
	type AiReviewLevel,
	type AiVerdict,
	type ReviewSong,
} from "./aiReviewPlan";
import { writeWithModel } from "./voice/intentModel";
import { defaultIntentModel, modelEndpoint } from "./voice/intentServer";
import { lyricsForQuery, lyricsForTrack } from "./lyrics";
import { notify, playerLanguage } from "./songBan";
import { cachedVideoTitle, getYouTubeVideoId, getYouTubeVideoInfo } from "./youtube";

const log = logger("player");

/**
 * AI song review (rules in lib/aiReviewPlan.ts): its switches and rules per
 * server and for every server, the verdicts it has reached, and the checks
 * playback calls.
 */

const store = settingStore<AiReviewLevel>(`${process.cwd()}/data/aiReview.json`);

export const aiReviewLevel = store.get;
export const replaceAiReviewLevel = store.replace;
/** Point the store at another file, for tests. */
export const useAiReviewFile = (file: string, cacheFile?: string) => {
	store.use(file);
	verdictFile = cacheFile ?? `${file}.verdicts`;
	verdicts = null;
};

// ---- Verdicts, cached by song and ruleset, kept across restarts ----

let verdictFile = `${process.cwd()}/data/aiReviewCache.json`;
let verdicts: Map<string, AiVerdict> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function loadVerdicts(): Map<string, AiVerdict> {
	if (verdicts) return verdicts;
	verdicts = new Map();
	try {
		if (existsSync(verdictFile)) {
			const now = Date.now();
			for (const [key, verdict] of Object.entries(JSON.parse(readFileSync(verdictFile, "utf8")) as Record<string, AiVerdict>)) {
				if (isFresh(verdict, now)) verdicts.set(key, verdict);
			}
		}
	} catch (error) {
		log.warn("AI review cache unreadable, starting empty", { error });
	}
	return verdicts;
}

function saveVerdictsSoon() {
	if (saveTimer) return;
	saveTimer = setTimeout(() => {
		saveTimer = null;
		try {
			writeFileSync(`${verdictFile}.tmp`, JSON.stringify(Object.fromEntries(loadVerdicts())));
			renameSync(`${verdictFile}.tmp`, verdictFile);
		} catch (error) {
			log.warn("Could not save the AI review cache", { error });
		}
	}, 5000);
	saveTimer.unref?.();
}

function remember(key: string, verdict: AiVerdict) {
	const all = loadVerdicts();
	// Re-inserted at the end, so the first key is the oldest
	all.delete(key);
	all.set(key, verdict);
	while (all.size > MAX_VERDICTS) all.delete(all.keys().next().value as string);
	saveVerdictsSoon();
}

/** Forget every verdict, for tests. */
export function forgetVerdicts() {
	verdicts = new Map();
}

// ---- What applies in a server ----

/** The rules a guild's songs are reviewed against; null when review is off there. */
export function activeRules(guildId: string): string[] | null {
	const server = store.get(guildId);
	const global = store.get(GLOBAL_SERVER_ID);
	return reviewsOn(server, global) ? rulesFor(server, global) : null;
}

// ---- Overrides: an admin's answer in place of the AI's ----

/** An admin's answer for a song in a guild; null when there is none, or review is off there. */
export function overriddenVerdict(guildId: string, videoId?: string | null): AiVerdict | null {
	const server = store.get(guildId);
	const global = store.get(GLOBAL_SERVER_ID);
	return switchedOn(server, global) ? overrideFor(server, global, videoId) : null;
}

/** Set a song to always or never play at a level (a guild id or "*"). False when the level is full. */
export function setOverride(level: string, entry: AiOverride): boolean {
	const current = store.get(level);
	const overrides = withOverride(current.overrides ?? [], entry);
	if (!overrides) return false;
	store.replace(level, { ...current, overrides });
	return true;
}

/** Let the AI decide a song again; the override removed, or null when there was none. */
export function removeOverride(level: string, videoId: string): AiOverride | null {
	const { overrides = [], ...rest } = store.get(level);
	const removed = overrides.find((entry) => entry.videoId === videoId);
	if (!removed) return null;
	const kept = overrides.filter((entry) => entry !== removed);
	store.replace(level, kept.length ? { ...rest, overrides: kept } : rest);
	return removed;
}

/** One of the AI's latest answers in a server, for the dashboard. */
export interface RecentReview {
	videoId: string;
	title: string;
	allow: boolean;
	reason?: string;
	at: number;
}

/** The AI's answers on songs that played, newest first; in memory only. */
const recent = new Map<string, RecentReview[]>();

function noteReview(guildId: string, song: ReviewSong, verdict: AiVerdict) {
	if (!song.videoId || verdict.override) return;
	const { videoId, title } = song;
	const entry: RecentReview = {
		videoId,
		title,
		allow: verdict.allow,
		...(verdict.reason ? { reason: verdict.reason } : {}),
		at: Date.now(),
	};
	const others = (recent.get(guildId) ?? []).filter((old) => old.videoId !== videoId);
	recent.set(guildId, [entry, ...others].slice(0, MAX_RECENT));
}

/**
 * The AI's latest answers in a server, one per song, newest first. Refused
 * songs also come from the moderation log, so those outlast a restart.
 */
export function recentReviews(guildId: string): RecentReview[] {
	const refused = readModLog(guildId).flatMap((entry): RecentReview[] => {
		const videoId = entry.kind === "ai_refused" && entry.url ? getYouTubeVideoId(entry.url) : null;
		if (!videoId) return [];
		return [{
			videoId,
			title: entry.title ?? videoId,
			allow: false,
			...(entry.detail ? { reason: entry.detail } : {}),
			at: entry.at,
		}];
	});
	const seen = new Set<string>();
	return [...(recent.get(guildId) ?? []), ...refused]
		.sort((a, b) => b.at - a.at)
		.filter((entry) => !seen.has(entry.videoId) && seen.add(entry.videoId))
		.slice(0, MAX_RECENT);
}

/** Whether there is a model to ask: without one, review lets everything through. */
export function modelConfigured() {
	return !!readSetting().VOICE_INTENT_MODEL_URL;
}

/** The model verdicts are reached by: a new model asks again. */
function modelName() {
	return modelEndpoint()?.model ?? defaultIntentModel();
}

/** What is already decided for a song in a guild, by an admin or else the AI, without asking anything. */
export function cachedVerdict(guildId: string, song: ReviewSong): AiVerdict | null {
	const decided = overriddenVerdict(guildId, song.videoId);
	if (decided) return decided;
	const rules = activeRules(guildId);
	if (!rules) return null;
	const verdict = loadVerdicts().get(verdictKey(song, rules, modelName()));
	return verdict && isFresh(verdict) ? verdict : null;
}

/** How long a lyrics lookup may hold up asking the model. */
const LYRICS_WAIT_MS = 5000;

/**
 * The song with its lyrics, if a lookup finds any in time. Only asked for
 * when the model is about to be asked, so a cached answer costs no lookup.
 * Nothing found, or no answer, leaves the song as it was.
 */
export async function withLyrics(song: ReviewSong): Promise<ReviewSong> {
	if (song.lyrics !== undefined) return song;
	const lookup = song.url
		? lyricsForTrack({
				url: song.url,
				title: song.title,
				channel: song.channel ?? undefined,
				durationInSec: song.durationInSec ?? undefined,
			})
		: lyricsForQuery(song.channel ? `${song.title} ${song.channel}` : song.title);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), LYRICS_WAIT_MS);
	});
	const found = await Promise.race([lookup.catch(() => null), late]).finally(() => clearTimeout(timer));
	const text = found?.instrumental ? "(instrumental)" : (found?.plain ?? found?.synced?.map((line) => line.text).join("\n") ?? null);
	return { ...song, lyrics: text || null };
}

/** Reviews running now, so a song asked about twice at once is asked once. */
const pending = new Map<string, Promise<AiVerdict | null>>();

/**
 * Review a song against explicit rules: the cached verdict, or the model's.
 * Null when there is no answer to be had (no model, it did not answer, or
 * its answer could not be read): the song is let through, and nothing is
 * cached, so it is asked about again next time.
 */
export async function reviewWithRules(song: ReviewSong, rules: string[], useCache = true): Promise<AiVerdict | null> {
	if (!rules.length || !modelConfigured()) return null;
	const model = modelName();
	const key = verdictKey(song, rules, model);
	if (useCache) {
		const hit = loadVerdicts().get(key);
		if (hit && isFresh(hit)) return hit;
		const waiting = pending.get(key);
		if (waiting) return waiting;
	}
	const asking = (async () => {
		const answer = await writeWithModel(reviewPrompt(await withLyrics(song), rules), readSetting(), 0);
		if (answer === undefined) return null;
		const verdict = parseVerdict(answer, rules.length);
		if (!verdict) {
			log.warn(`AI review answer unreadable for "${song.title}": ${answer.slice(0, 200)}`);
			return null;
		}
		if (useCache) remember(key, verdict);
		return verdict;
	})().finally(() => pending.delete(key));
	if (useCache) pending.set(key, asking);
	return asking;
}

/**
 * Review a song as a guild's rules stand, unless an admin decided on it; null
 * when review is off there or had no answer.
 */
export async function reviewInGuild(guildId: string, song: ReviewSong): Promise<AiVerdict | null> {
	const decided = overriddenVerdict(guildId, song.videoId);
	if (decided) return decided;
	const rules = activeRules(guildId);
	if (!rules) return null;
	const verdict = await reviewWithRules(song, rules);
	// An admin may have decided while the model was thinking
	return overriddenVerdict(guildId, song.videoId) ?? verdict;
}

/** What review needs from a resource. */
export function reviewSongOf(resource: Resource): ReviewSong {
	return {
		videoId: resource.videoId ?? resource.details?.id ?? getYouTubeVideoId(resource.url),
		title: resource.title,
		channel: resource.channel?.name ?? null,
		url: resource.url,
		durationInSec: Number(resource.details?.durationInSec) || null,
	};
}

/** A queued link as review needs it, looking its details up (cached) if need be. */
export async function reviewSongOfUrl(url: string): Promise<ReviewSong | null> {
	const videoId = getYouTubeVideoId(url);
	const info = await getYouTubeVideoInfo(url).catch(() => null);
	const title = info?.video_details.title ?? cachedVideoTitle(url);
	if (!title) return null;
	return {
		videoId,
		title,
		channel: info?.video_details.channel?.name ?? null,
		url,
		durationInSec: Number(info?.video_details.durationInSec) || null,
	};
}

/** Whether a queued link is known to be refused, from what is cached; for arming. */
export function knownRefused(guildId: string, url: string): boolean {
	const videoId = getYouTubeVideoId(url);
	const decided = overriddenVerdict(guildId, videoId);
	if (decided) return !decided.allow;
	// Verdicts are kept by video id: the title, dropped sooner, is only needed without one
	const title = cachedVideoTitle(url) ?? (videoId ? "" : null);
	if (title === null) return false;
	return cachedVerdict(guildId, { videoId, title })?.allow === false;
}

// ---- At play time ----

/** The notice that review stopped a song; posted unless `send` is false. */
export function announceRefused(player: CustomAudioPlayer, title: string, verdict: AiVerdict, send = true) {
	const key = verdict.override ? "ai_review_blocked" : verdict.reason ? "ai_review_skipped_reason" : "ai_review_skipped";
	const content = languageText(key, playerLanguage(player), {
		title,
		reason: verdict.reason ?? "",
	});
	if (send) notify(player, content);
	return content;
}

/** How a refused song is noted in the moderation log: one an admin blocked is not the AI's doing. */
export function refusalEntry(verdict: AiVerdict) {
	return verdict.override
		? { kind: "review_stopped" as const, fields: {} }
		: { kind: "ai_refused" as const, fields: verdict.reason ? { detail: verdict.reason } : {} };
}

/** Stop the track playing now, for a verdict against it, and say so. */
function stopRefused(player: CustomAudioPlayer, playing: Resource, verdict: AiVerdict) {
	// Already on its way out: it still counts as playing while it fades
	if (player.skipping) return;
	const why = verdict.override ? "An admin's block stopped" : "AI review stopped";
	const reason = verdict.override ? "" : `: ${verdict.reason ?? "no reason given"}`;
	log.info(`${why} "${playing.title}"${reason}`, { guild: player.guildId });
	const { kind, fields } = refusalEntry(verdict);
	modLog(player.guildId, kind, { title: playing.title, url: playing.url, ...fields });
	announceRefused(player, playing.title, verdict);
	player.stop();
}

/**
 * After a song is set to never play: stop it where it is playing now. Queued
 * copies are passed over as they come up, by the check in playResource.
 */
export function skipNowBlocked(players: Iterable<CustomAudioPlayer>, level: string, videoId: string) {
	for (const player of players) {
		if (level !== GLOBAL_SERVER_ID && player.guildId !== level) continue;
		const playing = player.nowPlaying;
		if (!playing || !player.isPlaying || reviewSongOf(playing).videoId !== videoId) continue;
		const verdict = overriddenVerdict(player.guildId, videoId);
		if (verdict?.allow === false) stopRefused(player, playing, verdict);
	}
}

/** Players whose queue is being reviewed now; `again` once the queue changed under it. */
const reviewingAhead = new WeakMap<CustomAudioPlayer, { again: boolean }>();

/**
 * Review the songs waiting at the head of a queue, then the radio's behind it,
 * as many in all as the server set, in the background: their verdicts are then cached for when they come up. One
 * at a time and in order, so a long queue does not crowd out what else the
 * model is asked. Called again meanwhile, it starts over from the head, where
 * songs already answered cost nothing.
 */
export function reviewAhead(player: CustomAudioPlayer) {
	const { guildId } = player;
	if (!activeRules(guildId) || !modelConfigured()) return;
	const running = reviewingAhead.get(player);
	if (running) {
		running.again = true;
		return;
	}
	const run = { again: true };
	reviewingAhead.set(player, run);
	void (async () => {
		try {
			while (run.again) {
				run.again = false;
				const waiting = [...player.queue, ...(player.radioOn ? player.radioQueue : [])].slice(0, store.get(guildId).ahead ?? DEFAULT_AHEAD);
				for (const url of new Set(waiting.map((item) => item.url))) {
					const song = await reviewSongOfUrl(url);
					if (run.again) break;
					if (song) await reviewInGuild(guildId, song);
					if (run.again) break;
				}
			}
		} catch (error) {
			log.warn("Reviewing the queue ahead failed", { guild: guildId, error });
		} finally {
			reviewingAhead.delete(player);
		}
	})();
}

/**
 * A track has started: review it, and the next ones queued, in the
 * background. If the playing one is refused while it is still on, it is
 * skipped.
 */
export function reviewAfterStart(player: CustomAudioPlayer, resource: Resource) {
	if (!activeRules(player.guildId)) return;
	const song = reviewSongOf(resource);
	void reviewInGuild(player.guildId, song).then((verdict) => {
		if (!verdict) return;
		noteReview(player.guildId, song, verdict);
		if (verdict.allow || player.nowPlaying !== resource || !player.isPlaying) return;
		stopRefused(player, resource, verdict);
	});
	reviewAhead(player);
}

// ---- Topics, for play limits ----

/** Whether a song is on a topic, from what is cached: null while it has not been judged. */
export function cachedTopic(song: ReviewSong, topic: string): boolean | null {
	if (!modelConfigured()) return null;
	const hit = loadVerdicts().get(topicKey(song, topic, modelName()));
	return hit && isFresh(hit) ? hit.allow : null;
}

/** Whether a song is on a topic, asking the model if need be; null when there is no answer. */
export async function judgeTopic(song: ReviewSong, topic: string): Promise<boolean | null> {
	if (!modelConfigured()) return null;
	const key = topicKey(song, topic, modelName());
	const hit = loadVerdicts().get(key);
	if (hit && isFresh(hit)) return hit.allow;
	const waiting = pending.get(key);
	if (waiting) return (await waiting)?.allow ?? null;
	const asking = (async () => {
		const answer = await writeWithModel(topicPrompt(await withLyrics(song), topic), readSetting(), 0);
		if (answer === undefined) return null;
		const verdict = parseTopic(answer);
		if (verdict) remember(key, verdict);
		else log.warn(`Topic answer unreadable for "${song.title}": ${answer.slice(0, 200)}`);
		return verdict;
	})().finally(() => pending.delete(key));
	pending.set(key, asking);
	return (await asking)?.allow ?? null;
}
