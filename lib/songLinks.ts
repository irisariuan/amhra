import { settingStore } from "./settingStore";
import type { SongInfo } from "./songInfoPlan";
import { type Link, type LinkOption, linkOf, mostPopular, optionsOf, say, tidy, type VideoLinks } from "./songLinkPlan";

/**
 * Which song each video is linked to by hand: what people picked and reported, and what an admin set for everyone.
 * Kept by video, with the Discord user ids of who said it, so that a person can take it back. Nobody is shown who
 * said what, only how many. The rules are in lib/songLinkPlan.ts.
 */
const store = settingStore<VideoLinks>(`${process.cwd()}/data/songLinks.json`);
export const useSongLinkFile = store.use;

/** Videos one person can have a say in. */
export const MAX_VIDEOS = 1_000;

export const linkFor = (videoId: string, auto: SongInfo | null | undefined, person?: string | null): Link => linkOf(store.get(videoId), auto, person);
export const optionsFor = (videoId: string, auto: SongInfo | null | undefined): LinkOption[] => optionsOf(store.get(videoId), auto);
/** Whether anyone said anything about a video's link. */
export const isLinked = (videoId: string) => Object.keys(store.get(videoId)).length > 0;
export const adminLink = (videoId: string) => store.get(videoId).set ?? null;
/** What a person said about a video's link. */
export const saidBy = (videoId: string, person: string) => store.get(videoId).people?.[person] ?? null;

function change(videoId: string, title: string, how: (links: VideoLinks) => VideoLinks) {
	const links = { songs: {}, people: {}, ...store.get(videoId) };
	store.replace(videoId, tidy(how({ ...links, title: title || links.title || "" })) ?? {});
}

/** Link a video for a person, report a song as wrong for it, or with null take back what they said. False when they have a say in too many. */
export function sayLink(video: { id: string; title: string }, person: string, what: { pick: SongInfo } | { wrong: string } | null, now = Date.now()): boolean {
	const before = saidBy(video.id, person);
	if (what && !before && saidOf(person).length >= MAX_VIDEOS) return false;
	if (!what && !before) return true;
	change(video.id, video.title, (links) => {
		const { [person]: _old, ...people } = links.people;
		const said = say(before ?? undefined, what && "pick" in what ? { pick: what.pick.recording } : what, now);
		const songs = what && "pick" in what ? { ...links.songs, [what.pick.recording]: what.pick } : links.songs;
		return { ...links, songs, people: said ? { ...people, [person]: said } : people };
	});
	return true;
}

/** Set a video's link for everyone; null for none at all, undefined to leave it to people again. */
export function setLink(video: { id: string; title: string }, song: SongInfo | null | undefined, by: string, now = Date.now()) {
	change(video.id, video.title, ({ set: _old, ...links }) =>
		song === undefined ? links : { ...links, songs: song ? { ...links.songs, [song.recording]: song } : links.songs, set: { pick: song?.recording ?? null, by, at: now } },
	);
}

// ---- What one person said, for /privacy ----

export function saidOf(person: string) {
	return Object.entries(store.all()).flatMap(([videoId, { title, songs, people }]) => {
		const said = people?.[person];
		if (!said) return [];
		const { pick, wrong, at } = said;
		const song = pick && songs?.[pick];
		return [{ videoId, title: title ?? "", ...(song ? { linkedTo: { recording: song.recording, title: song.title, artist: song.artist } } : {}), ...(wrong ? { reported: wrong } : {}), at }];
	});
}

/** Take back all a person said. Returns for how many videos. */
export function forgetLinks(person: string): number {
	const said = saidOf(person);
	for (const { videoId, title } of said) sayLink({ id: videoId, title }, person, null);
	return said.length;
}

// ---- For admins ----

export interface LinkedVideo {
	videoId: string;
	title: string;
	/** What everyone without a pick of their own sees. */
	shown: SongInfo | null;
	byAdmin: boolean;
	picks: number;
	reports: number;
	/** When someone last said something. */
	at: number;
}

/** The videos somebody linked or reported, the last ones first. `autoOf` tells the automatic match of one. */
export function linkedVideos(autoOf: (videoId: string) => SongInfo | null | undefined, max = 500): LinkedVideo[] {
	return Object.entries(store.all())
		.map(([videoId, links]): LinkedVideo => {
			const people = Object.values(links.people ?? {});
			return {
				videoId,
				title: links.title ?? "",
				shown: linkOf(links, autoOf(videoId)).song,
				byAdmin: !!links.set,
				picks: people.filter(({ pick }) => pick).length,
				reports: people.filter(({ wrong }) => wrong?.length).length,
				at: Math.max(links.set?.at ?? 0, ...people.map(({ at }) => at)),
			};
		})
		.sort((a, b) => b.at - a.at)
		.slice(0, max);
}

export const recommended = (options: LinkOption[]) => mostPopular(options)?.song.recording ?? null;
