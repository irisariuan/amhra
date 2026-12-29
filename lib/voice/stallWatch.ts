import type { Message } from "discord.js";
import type { CustomAudioPlayer, Resource } from "../custom";
import type { Language } from "../interaction";
import { languageText } from "../language";
import { loadingEmoji } from "../loadingEmoji";
import { logger } from "../log/logger";
import { notify, playerLanguage } from "../songBan";
import { cachedVideoTitle } from "../youtube";
import { TooLargeToCacheError } from "./cache";
import { isRadioPick, listenersOf } from "./listenHistory";
import type { LoadingData } from "./loading";
import { streamTrack } from "./native";
import { nativeFetchingIds, nativeFetchReady } from "./nativeFetch";
import { isSeekable } from "./opusStream";
import { planStall } from "./stallPlan";

/**
 * Looks after songs that load for long or stand still: starts a stalled one
 * again, moves on from one that never comes, and tells the channel meanwhile.
 * The rules are in stallPlan.ts.
 */

const log = logger("player");

const SWEEP_MS = 1_000;
/** A wait has to last this long before the channel hears about it. */
const NOTICE_AFTER_MS = 8_000;
/** The same for whoever asked for the song and waits for the answer. */
const REPLY_AFTER_MS = 1_500;

let sweeper: ReturnType<typeof setInterval> | null = null;

export function bindStallWatch(players: () => Iterable<CustomAudioPlayer>) {
	if (sweeper) return;
	sweeper = setInterval(() => sweepPlayback(players()), SWEEP_MS);
	sweeper.unref?.();
}

/** One look at every queue. Exported for tests. */
export function sweepPlayback(players: Iterable<CustomAudioPlayer>, now = Date.now()) {
	const seen = new Set<CustomAudioPlayer>();
	for (const player of players) {
		seen.add(player);
		try {
			if (!player.native) listenIn(player);
			else recover(player, now);
			tellChannel(player, now);
		} catch (error) {
			log.error("Could not look after a player", { guild: player.guildId, error });
		}
	}
	// Its player is gone, and what it waited for with it
	for (const player of notices.keys()) if (!seen.has(player)) takeBack(player);
}

/** Without the sidecar nobody reports where a song is, so it is read off its stream. */
function listenIn(player: CustomAudioPlayer) {
	const stream = player.nowPlaying?.volume;
	if (player.isPlaying && isSeekable(stream)) player.reportPosition(stream.positionMs);
}

function recover(player: CustomAudioPlayer, now: number) {
	const { stall, nowPlaying } = player;
	const id = nowPlaying?.videoId;
	if (stall.since === null || stall.recovering || !id || !player.isPlaying || player.isPaused || player.loading) return;
	const streams = streamTrack(id);
	const plan = planStall(
		{ since: stall.since, triedAt: stall.triedAt, tries: stall.tries },
		streams ? null : nativeFetchingIds().includes(id),
		now,
	);
	if (plan === "wait") return;
	stall.recovering = true;
	if (plan === "retry") return void startAgain(player, nowPlaying, id, streams);
	log.warn(`"${nowPlaying.title}" stopped coming; moving on`, { guild: player.guildId });
	tellOnce(player, nowPlaying.url, "stall_gave_up", nowPlaying.title);
	player.leaveSong();
}

/** Get the rest of a song whose download died, and play on from where it stopped. */
async function startAgain(player: CustomAudioPlayer, song: Resource, id: string, streams: boolean) {
	const here = () => player.nowPlaying === song && player.isPlaying && !player.loading;
	log.info(`Getting "${song.title}" again: it stopped coming`, { guild: player.guildId });
	try {
		if (!streams) {
			await nativeFetchReady(id).catch((error) => {
				// Too big to cache: the sidecar streams it from here on
				if (!(error instanceof TooLargeToCacheError)) throw error;
			});
		}
		if (here() && player.stall.since !== null) player.playAgainFromHere();
	} catch (error) {
		log.warn(`Could not get "${song.title}" again`, { guild: player.guildId, error });
		if (here()) player.stall.retried(player.getCurrentSongPosition() ?? 0, Date.now());
	} finally {
		if (here()) player.stall.recovering = false;
	}
}

/** The last song each queue was told about, so one on repeat is not told over and over. */
const toldOf = new WeakMap<CustomAudioPlayer, string>();

function tellOnce(player: CustomAudioPlayer, url: string, id: string, title: string) {
	if (toldOf.get(player) === url || !listenersOf(player).length) return;
	toldOf.set(player, url);
	notify(player, languageText(id, playerLanguage(player), { title, url }));
}

/** A song nobody waits for an answer about could not be had. The radio's own picks are passed over quietly. */
export function tellLoadFailed(player: CustomAudioPlayer, url: string, title?: string | null) {
	if (isRadioPick(player.voiceKey, url)) return;
	// The queue stopped there, with songs left (goOnAfterFailure)
	const stopped = !player.busy && !player.wait && player.queue.length > 0;
	tellOnce(player, url, stopped ? "load_failed_stopped" : "load_failed", title ?? cachedVideoTitle(url) ?? url);
}

/** "Loading <song>", and under it what that is waiting for. */
export function loadingText(loading: LoadingData, language: Language, emoji: string) {
	const text = languageText("loading_song", language, { title: loading.title ?? loading.url, url: loading.url });
	const stage = loading.stage && `\n-# ${languageText(`loading_${loading.stage}`, language)}`;
	return `${emoji} ${text}${stage ?? ""}`;
}

/**
 * Keep the answer to whoever asked for a song up to date while it loads: the
 * one loading as this is called, and no other after it.
 * Call the returned function, and wait for it, before the final answer: it
 * stops the updates and lets one on its way land first.
 */
export function followLoading(player: CustomAudioPlayer, language: Language, edit: (content: string) => Promise<unknown>) {
	const emoji = loadingEmoji();
	const mine = player.loading;
	let shown = "";
	let editing: Promise<unknown> | null = null;
	const timer = setInterval(() => {
		const loading = player.loading === mine ? player.shownLoading() : null;
		if (editing || !loading || Date.now() - loading.since < REPLY_AFTER_MS) return;
		const text = loadingText(loading, language, emoji);
		if (text === shown) return;
		shown = text;
		editing = edit(text)
			.catch((error) => log.debug("Could not update a loading answer", { guild: player.guildId, error }))
			.finally(() => {
				editing = null;
			});
	}, 500);
	return async () => {
		clearInterval(timer);
		await editing;
	};
}

interface Notice {
	text: string;
	emoji: string;
	message: Promise<Message | null>;
}

const notices = new Map<CustomAudioPlayer, Notice>();

/** What the channel should read about this queue right now, if anything. */
export function noticeText(player: CustomAudioPlayer, emoji: string, now: number): string | null {
	const language = playerLanguage(player);
	const loading = player.shownLoading(now);
	if (loading) {
		if (player.loading?.told || now - loading.since < NOTICE_AFTER_MS) return null;
		return loadingText(loading, language, emoji);
	}
	const since = player.isPlaying && !player.isPaused ? player.stall.since : null;
	if (since === null || now - since < NOTICE_AFTER_MS || !player.nowPlaying) return null;
	const { title, url } = player.nowPlaying;
	return `${emoji} ${languageText("stalled_song", language, { title, url })}`;
}

/** One message per queue, there only while it waits. */
function tellChannel(player: CustomAudioPlayer, now: number) {
	const notice = notices.get(player);
	const emoji = notice?.emoji ?? loadingEmoji();
	const text = noticeText(player, emoji, now);
	if (text === null) return void takeBack(player);
	if (text === notice?.text) return;
	const failed = (error: unknown) => {
		log.debug("Could not post or update a waiting notice", { guild: player.guildId, error });
		return null;
	};
	if (notice) {
		notice.text = text;
		notice.message = notice.message.then((message) => message && message.edit({ content: text, allowedMentions: { parse: [] } }).catch(failed));
		return;
	}
	const { channel } = player;
	if (!channel?.isSendable() || !listenersOf(player).length) return;
	notices.set(player, {
		text,
		emoji,
		message: channel.send({ content: text, flags: ["SuppressEmbeds"], allowedMentions: { parse: [] } }).catch(failed),
	});
}

function takeBack(player: CustomAudioPlayer) {
	const notice = notices.get(player);
	if (!notice) return;
	notices.delete(player);
	void notice.message.then((message) => message?.delete()).catch(() => {});
}
