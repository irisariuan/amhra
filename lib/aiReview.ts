import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { CustomAudioPlayer, Resource } from "./custom";
import { GLOBAL_SERVER_ID } from "./guildSetting";
import { Language } from "./interaction";
import { languageText, parseLocale } from "./language";
import { dcb, globalApp } from "./misc";
import { serverValue } from "./serverSetting";
import { readSetting } from "./setting";
import { settingStore } from "./settingStore";
import {
	isFresh,
	MAX_VERDICTS,
	parseTopic,
	parseVerdict,
	reviewPrompt,
	topicKey,
	topicPrompt,
	reviewsOn,
	rulesFor,
	verdictKey,
	type AiReviewLevel,
	type AiVerdict,
	type ReviewSong,
} from "./aiReviewPlan";
import { writeWithModel } from "./voice/intentModel";
import { defaultIntentModel, modelEndpoint } from "./voice/intentServer";
import { lyricsForQuery, lyricsForTrack } from "./lyrics";
import { cachedVideoTitle, getYouTubeVideoId, getYouTubeVideoInfo } from "./youtube";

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
		globalApp.warn(`AI review cache unreadable, starting empty: ${error}`);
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
			globalApp.warn(`Could not save the AI review cache: ${error}`);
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

/** Whether there is a model to ask: without one, review lets everything through. */
export function modelConfigured() {
	return !!readSetting().VOICE_INTENT_MODEL_URL;
}

/** The model verdicts are reached by: a new model asks again. */
function modelName() {
	return modelEndpoint()?.model ?? defaultIntentModel();
}

/** A verdict already reached for a song in a guild, without asking anything. */
export function cachedVerdict(guildId: string, song: ReviewSong): AiVerdict | null {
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
			globalApp.warn(`AI review answer unreadable for "${song.title}": ${answer.slice(0, 200)}`);
			return null;
		}
		if (useCache) remember(key, verdict);
		return verdict;
	})().finally(() => pending.delete(key));
	if (useCache) pending.set(key, asking);
	return asking;
}

/** Review a song as a guild's rules stand; null when review is off there or had no answer. */
export function reviewInGuild(guildId: string, song: ReviewSong): Promise<AiVerdict | null> {
	const rules = activeRules(guildId);
	return rules ? reviewWithRules(song, rules) : Promise.resolve(null);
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
async function reviewSongOfUrl(url: string): Promise<ReviewSong | null> {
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
	const title = cachedVideoTitle(url);
	if (!title) return false;
	return cachedVerdict(guildId, { videoId: getYouTubeVideoId(url), title })?.allow === false;
}

// ---- At play time ----

function guildLanguageOf(player: CustomAudioPlayer): Language {
	const channel = player.channel;
	const guild = channel && "guild" in channel ? channel.guild : null;
	const chosen = serverValue(player.guildId, "language") as Language | undefined;
	const language = chosen ?? (guild ? parseLocale(guild.preferredLocale) : Language.English);
	return language === Language.Unsupported ? Language.English : language;
}

/** Say in the player's channel that review stopped a song. */
export function announceRefused(player: CustomAudioPlayer, title: string, verdict: AiVerdict) {
	const channel = player.channel;
	if (!channel?.isSendable()) return;
	const language = guildLanguageOf(player);
	const content = languageText(verdict.reason ? "ai_review_skipped_reason" : "ai_review_skipped", language, {
		title,
		reason: verdict.reason ?? "",
	});
	channel
		.send({ content, flags: ["SuppressEmbeds"], allowedMentions: { parse: [] } })
		.catch((error) => globalApp.warn(`Could not announce an AI review skip: ${error}`));
}

/**
 * A track has started: review it, and the next one queued, in the
 * background. If the playing one is refused while it is still on, it is
 * skipped; the next one's verdict is then cached for when it comes up.
 */
export function reviewAfterStart(player: CustomAudioPlayer, resource: Resource) {
	if (!activeRules(player.guildId)) return;
	void reviewInGuild(player.guildId, reviewSongOf(resource)).then((verdict) => {
		if (!verdict || verdict.allow) return;
		if (player.nowPlaying !== resource || !player.isPlaying) return;
		dcb.log(`AI review refused ${resource.url} in ${player.guildId}: ${verdict.reason ?? "no reason"}`);
		announceRefused(player, resource.title, verdict);
		player.stop();
	});
	const next = player.queue.at(0);
	if (next) {
		void reviewSongOfUrl(next.url).then((song) => (song ? reviewInGuild(player.guildId, song) : null));
	}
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
		else globalApp.warn(`Topic answer unreadable for "${song.title}": ${answer.slice(0, 200)}`);
		return verdict;
	})().finally(() => pending.delete(key));
	pending.set(key, asking);
	return (await asking)?.allow ?? null;
}
