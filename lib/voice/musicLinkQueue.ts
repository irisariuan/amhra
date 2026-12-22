//! Queueing a Spotify or Apple Music link's songs once they are found on
//! YouTube. /play finds the first song itself, to start playing at once; the
//! rest are found here, a few at a time, and queued in the link's order.

import { type ChatInputCommandInteraction, escapeMarkdown } from "discord.js";
import type { CustomAudioPlayer } from "../custom";
import type { Language } from "../interaction";
import { languageText } from "../language";
import { logger } from "../log/logger";
import {
	insertIndexAfter,
	missedList,
	type MusicListing,
	type MusicTrack,
	readyRun,
} from "../musicLinkPlan";
import { matchTrack, matchTracks } from "../musicLinks";
import { tooLongHere } from "../moderation";
import { serverValue } from "../serverSetting";
import { songBanFor, songFacts } from "../songBan";
import type { YouTubeVideo } from "../youtube";

const log = logger("player");

/** Why a song of a link was left out under the server's rules. */
export type LinkRefusal = "banned" | "long";


/** Songs of a link left out under the server's rules, by why. */
export interface LinkLeftOut {
	banned: number;
	long: number;
}

/**
 * The server's rules for a link's songs, the same as for YouTube songs and
 * playlists: song bans (lib/songBan.ts), the longest song allowed and the
 * queue limit (lib/moderation.ts), and whom the songs are credited to.
 */
export interface LinkRules {
	/** Why a song may not be queued before it is looked for, by its own length */
	refuseTrack: (song: MusicTrack) => LinkRefusal | null;
	/** Why the song found on YouTube may not be queued */
	refuseVideo: (video: YouTubeVideo) => LinkRefusal | null;
	/** How many of the link's songs they may queue in all, the first included */
	room: number;
	/** Who queued the link, credited on each song */
	by?: string;
	/** For the summary: the server's longest song, in minutes, and queue limit */
	maxMinutes: number;
	queueLimit: number;
}

/** No rules: everything may be queued (tests, and callers with none to apply). */
export const NO_LINK_RULES: LinkRules = {
	refuseTrack: () => null,
	refuseVideo: () => null,
	room: Infinity,
	maxMinutes: 0,
	queueLimit: 0,
};

/** A server's rules for a link queued by `by`, who may queue `room` songs. */
export function serverLinkRules(guildId: string, by: string | undefined, room: number): LinkRules {
	const long = (seconds: number | null | undefined) => tooLongHere(guildId, seconds);
	return {
		refuseTrack: (song) => (long(song.durationSec) ? "long" : null),
		refuseVideo: (video) => {
			if (songBanFor(guildId, songFacts(video.url, video.title))) return "banned";
			return long(video.durationInSec) ? "long" : null;
		},
		room,
		by,
		maxMinutes: serverValue(guildId, "maxSongMinutes") ?? 0,
		queueLimit: serverValue(guildId, "queueLimit") ?? 0,
	};
}

/** The lines saying which of a link's songs were left out, and why. */
export function leftOutNote(
	leftOut: LinkLeftOut & { limited?: number },
	rules: LinkRules,
	language: Language,
): string {
	let note = "";
	if (leftOut.banned) note += `\n${languageText("song_ban_playlist_some", language, { count: leftOut.banned })}`;
	if (leftOut.long) {
		note += `\n${languageText("song_too_long_playlist_some", language, { count: leftOut.long, max: rules.maxMinutes })}`;
	}
	if (leftOut.limited) {
		note += `\n${languageText("queue_limit_playlist_some", language, { count: leftOut.limited, max: rules.queueLimit })}`;
	}
	return note;
}

/**
 * A service's playlist or album title, safe inside a Markdown link's text:
 * anyone can name a playlist, and a `]` would end the link early.
 */
export function linkTitle(title: string): string {
	return escapeMarkdown(title).replace(/[[\]]/g, "\\$&");
}

/** How many songs from the top are tried before a link counts as unplayable. */
const FIRST_TRIES = 5;

/**
 * The first song of the link that is on YouTube and may be played here,
 * trying the first few that are looked for. `first` is null when none of
 * them is; `leftOut` counts those passed over under the server's rules.
 */
export async function firstMatch(
	songs: MusicTrack[],
	rules: LinkRules = NO_LINK_RULES,
	match: (song: MusicTrack) => Promise<YouTubeVideo | null> = matchTrack,
): Promise<{
	first: { index: number; video: YouTubeVideo } | null;
	leftOut: LinkLeftOut;
	/** Looked for and not found on YouTube */
	missed: MusicTrack[];
	/** The last song found and left out under the rules, to name it */
	refused: YouTubeVideo | null;
}> {
	const leftOut: LinkLeftOut = { banned: 0, long: 0 };
	const missed: MusicTrack[] = [];
	let refused: YouTubeVideo | null = null;
	let tries = 0;
	for (let index = 0; index < songs.length && tries < FIRST_TRIES; index++) {
		// Too long by the service's own length: not worth a search
		const early = rules.refuseTrack(songs[index]);
		if (early) {
			leftOut[early]++;
			continue;
		}
		tries++;
		const video = await match(songs[index]).catch(() => null);
		if (!video) {
			missed.push(songs[index]);
			continue;
		}
		const refusal = rules.refuseVideo(video);
		if (refusal) {
			leftOut[refusal]++;
			refused = video;
			continue;
		}
		return { first: { index, video }, leftOut, missed, refused };
	}
	return { first: null, leftOut, missed, refused };
}

/**
 * Find the link's other songs and queue them, in order, behind the first.
 * Stops when the player is reset meanwhile (/stop, leaving), so a /stop is
 * not undone by songs arriving afterwards, even into a session started
 * since. Ends with a message saying how many were found.
 */
export async function queueRestOfLink({
	interaction,
	player,
	listing,
	first,
	next,
	language,
	rules = NO_LINK_RULES,
	missedBefore = listing.tracks.slice(0, first.index),
	match = matchTrack,
}: {
	/** Where the summary goes; none for the dashboard, which shows its own. */
	interaction?: Pick<ChatInputCommandInteraction, "followUp">;
	player: CustomAudioPlayer;
	listing: MusicListing;
	first: { index: number; video: YouTubeVideo };
	next: boolean;
	language: Language;
	/** The server's rules, as for YouTube songs; none in tests */
	rules?: LinkRules;
	/**
	 * The songs before the first that were looked for and not found
	 * (firstMatch). Those it left out under the rules were said in the reply.
	 */
	missedBefore?: MusicTrack[];
	/** How a song is found; the YouTube search, except in tests. */
	match?: (song: MusicTrack) => Promise<YouTubeVideo | null>;
}) {
	const songs = listing.tracks.slice(first.index + 1);
	if (!songs.length) return;
	// The songs before the first match that were tried and not found
	const missed: MusicTrack[] = [...missedBefore];
	const leftOut = { banned: 0, long: 0, limited: 0 };
	let found = 1;
	let lastUrl: string | null = first.video.url;
	// How many more they may queue, past the first
	const room = rules.room - 1;
	let full = room <= 0;
	// A queue that merely ran dry (a short first song) is not a stop: the
	// rest still goes in
	const generation = player.generation;
	let stopped = false;
	const stillWanted = () => {
		if (player.generation !== generation) stopped = true;
		return !stopped && !full;
	};

	// Songs too long by their own length are not looked for
	const wanted: MusicTrack[] = [];
	for (const song of songs) {
		const refusal = rules.refuseTrack(song);
		if (refusal) leftOut[refusal]++;
		else wanted.push(song);
	}

	const results: (YouTubeVideo | null | undefined)[] = new Array(wanted.length).fill(undefined);
	let flushed = 0;
	if (!full) {
		await matchTracks(
			wanted,
			(index, video) => {
				results[index] = video;
				const { run, next: upTo } = readyRun(results, flushed);
				if (!run.length || !stillWanted()) return;
				const urls: string[] = [];
				run.forEach((item, offset) => {
					const refusal = item ? rules.refuseVideo(item) : null;
					if (!item) missed.push(wanted[flushed + offset]);
					else if (refusal) leftOut[refusal]++;
					else if (found - 1 + urls.length < room) urls.push(item.url);
					else leftOut.limited++;
				});
				flushed = upTo;
				if (found - 1 + urls.length >= room) full = true;
				if (!urls.length) return;
				player.bulkAddToQueue(urls, false, insertIndexAfter(player.queue, lastUrl, next), undefined, rules.by);
				lastUrl = urls.at(-1) ?? lastUrl;
				found += urls.length;
			},
			stillWanted,
			4,
			match,
		);
	}
	if (stopped) {
		log.info(`Stopped queueing ${listing.link.url}: the player was stopped`, { guild: player.guildId });
		return;
	}
	// Once their share of the queue is full, what was already found is told
	// as it is, and the rest (never looked for) as past the limit
	if (full) {
		for (let index = flushed; index < wanted.length; index++) {
			const item = results[index];
			const refusal = item ? rules.refuseVideo(item) : null;
			if (item === null) missed.push(wanted[index]);
			else if (refusal) leftOut[refusal]++;
			else leftOut.limited++;
		}
	}

	if (!interaction) return;
	let content = languageText("music_link_done", language, {
		found,
		total: listing.tracks.length,
		title: linkTitle(listing.title),
		url: listing.link.url,
	});
	if (missed.length) {
		const { names, more } = missedList(missed);
		content += `\n${languageText("music_link_missed", language, { songs: escapeMarkdown(names) })}`;
		if (more) content += ` ${languageText("music_link_missed_more", language, { count: more })}`;
	}
	content += leftOutNote(leftOut, rules, language);
	await interaction.followUp({ content, flags: ["SuppressEmbeds"] }).catch((error: unknown) => {
		log.warn("Could not post the music link summary", { guild: player.guildId, error });
	});
}
