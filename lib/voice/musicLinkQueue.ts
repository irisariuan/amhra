//! Queueing a Spotify or Apple Music link's songs once they are found on
//! YouTube. /play finds the first song itself, to start playing at once; the
//! rest are found here, a few at a time, and queued in the link's order.

import { type ChatInputCommandInteraction, escapeMarkdown } from "discord.js";
import type { CustomAudioPlayer } from "../custom";
import type { Language } from "../interaction";
import { languageText } from "../language";
import { globalApp } from "../misc";
import {
	insertIndexAfter,
	missedList,
	type MusicListing,
	type MusicTrack,
	readyRun,
} from "../musicLinkPlan";
import { matchTrack, matchTracks } from "../musicLinks";
import type { YouTubeVideo } from "../youtube";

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
 * The first song of the link that is on YouTube, trying the first few. Null
 * when none of them is.
 */
export async function firstMatch(
	songs: MusicTrack[],
): Promise<{ index: number; video: YouTubeVideo } | null> {
	for (let index = 0; index < Math.min(FIRST_TRIES, songs.length); index++) {
		const video = await matchTrack(songs[index]).catch(() => null);
		if (video) return { index, video };
	}
	return null;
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
	match = matchTrack,
}: {
	/** Where the summary goes; none for the dashboard, which shows its own. */
	interaction?: Pick<ChatInputCommandInteraction, "followUp">;
	player: CustomAudioPlayer;
	listing: MusicListing;
	first: { index: number; video: YouTubeVideo };
	next: boolean;
	language: Language;
	/** How a song is found; the YouTube search, except in tests. */
	match?: (song: MusicTrack) => Promise<YouTubeVideo | null>;
}) {
	const songs = listing.tracks.slice(first.index + 1);
	if (!songs.length) return;
	// The songs before the first match were tried and not found
	const missed: MusicTrack[] = listing.tracks.slice(0, first.index);
	let found = 1;
	let lastUrl: string | null = first.video.url;
	// A queue that merely ran dry (a short first song) is not a stop: the
	// rest still goes in
	const generation = player.generation;
	let stopped = false;
	const stillWanted = () => {
		if (player.generation !== generation) stopped = true;
		return !stopped;
	};

	const results: (YouTubeVideo | null | undefined)[] = new Array(songs.length).fill(undefined);
	let flushed = 0;
	await matchTracks(
		songs,
		(index, video) => {
			results[index] = video;
			const { run, next: upTo } = readyRun(results, flushed);
			if (!run.length || !stillWanted()) return;
			const urls: string[] = [];
			run.forEach((item, offset) => {
				if (item) urls.push(item.url);
				else missed.push(songs[flushed + offset]);
			});
			flushed = upTo;
			if (!urls.length) return;
			player.bulkAddToQueue(urls, false, insertIndexAfter(player.queue, lastUrl, next));
			lastUrl = urls.at(-1) ?? lastUrl;
			found += urls.length;
		},
		stillWanted,
		4,
		match,
	);
	if (stopped) {
		globalApp.warn(`Stopped queueing ${listing.link.url}: the player was stopped`);
		return;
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
	await interaction.followUp({ content, flags: ["SuppressEmbeds"] }).catch((error: unknown) => {
		globalApp.warn(`Could not post the music link summary: ${(error as Error).message}`);
	});
}
