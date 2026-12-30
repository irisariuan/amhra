import type { SongInfo } from "./songInfoPlan";

/**
 * Which song of MusicBrainz a video is linked to, where people have a say in it. Pure; lib/songLinks.ts keeps it.
 *
 *     an admin's link  ──►  else the person's own  ──►  else the most popular one  ──►  else the automatic match
 *
 * A pick counts for its song, a report against it. The automatic match stays until another song has more
 * for it than against it, or until more people reported it than picked it.
 */

/** What one person said about a video's link. */
export interface Say {
	/** Recording id of the song they linked it to. */
	pick?: string;
	/** Those they reported as wrong. */
	wrong?: string[];
	at: number;
}

export interface VideoLinks {
	/** The video's title, for the list. */
	title: string;
	/** The songs picked, by recording id. */
	songs: Record<string, SongInfo>;
	/** By Discord user id. */
	people: Record<string, Say>;
	/** What an admin set for everyone; null for "none of them": the video's own title is shown. */
	set?: { pick: string | null; by: string; at: number };
}

export interface LinkOption {
	song: SongInfo;
	/** How many people picked it, and reported it. */
	picks: number;
	reports: number;
	/** The bot found it by itself. */
	auto: boolean;
}

/** How a link came to be. */
export type LinkedBy = "admin" | "you" | "people" | "auto";
export interface Link {
	song: SongInfo | null;
	/** Null when nothing is linked, and nobody decided that. */
	by: LinkedBy | null;
}

/** Most songs one person can report for a video. */
const MAX_WRONG = 20;

const score = ({ picks, reports }: LinkOption) => picks - reports;

/** The songs there are to choose from for a video, the most popular first. `auto` is the automatic match. */
export function optionsOf(links: Partial<VideoLinks>, auto: SongInfo | null | undefined): LinkOption[] {
	const options = new Map<string, LinkOption & { since: number }>();
	const add = (song: SongInfo, since: number) => {
		const known = options.get(song.recording);
		if (known) known.since = Math.min(known.since, since);
		else options.set(song.recording, { song, picks: 0, reports: 0, auto: song.recording === auto?.recording, since });
	};
	// The automatic match wins a tie, then the one picked first. Once picked it is shown as picked
	if (auto) add(links.songs?.[auto.recording] ?? auto, 0);
	const people = Object.values(links.people ?? {});
	for (const { pick, at } of people) {
		const song = pick && links.songs?.[pick];
		if (!song) continue;
		add(song, at);
		options.get(pick)!.picks++;
	}
	for (const { wrong } of people) for (const id of wrong ?? []) if (options.has(id)) options.get(id)!.reports++;
	return [...options.values()].sort((a, b) => score(b) - score(a) || a.since - b.since).map(({ since: _since, ...option }) => option);
}

/** The one to recommend, leaving out those in `without`. Null when more people say it is wrong than right. */
export function mostPopular(options: LinkOption[], without: string[] = []): LinkOption | null {
	return options.find((option) => !without.includes(option.song.recording) && (option.auto ? score(option) >= 0 : score(option) > 0)) ?? null;
}

/** What a video is linked to for a person, or for everyone else without one. */
export function linkOf(links: Partial<VideoLinks>, auto: SongInfo | null | undefined, person?: string | null): Link {
	const { set, songs, people } = links;
	if (set) return { song: (set.pick && songs?.[set.pick]) || null, by: "admin" };
	const own = person ? people?.[person] : undefined;
	const picked = own?.pick && songs?.[own.pick];
	if (picked) return { song: picked, by: "you" };
	const best = mostPopular(optionsOf(links, auto), own?.wrong);
	if (!best) return { song: null, by: null };
	return { song: best.song, by: best.picks > 0 ? "people" : "auto" };
}

/** What a person says from now on. Null when nothing is left of it. */
export function say(before: Say | undefined, change: { pick: string } | { wrong: string } | null, at: number): Say | null {
	if (!change) return null;
	const wrong = before?.wrong ?? [];
	if ("pick" in change) {
		const rest = wrong.filter((id) => id !== change.pick);
		return { pick: change.pick, ...(rest.length ? { wrong: rest } : {}), at };
	}
	const kept = before?.pick && before.pick !== change.wrong ? { pick: before.pick } : {};
	return { ...kept, wrong: [...wrong.filter((id) => id !== change.wrong), change.wrong].slice(-MAX_WRONG), at };
}

/** Without the songs nobody links to any more. Null when nobody said anything. */
export function tidy(links: VideoLinks): VideoLinks | null {
	const people = Object.values(links.people);
	if (!people.length && !links.set) return null;
	const used = new Set([links.set?.pick, ...people.map(({ pick }) => pick)]);
	return { ...links, songs: Object.fromEntries(Object.entries(links.songs).filter(([id]) => used.has(id))) };
}
