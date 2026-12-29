import { scriptJson } from "./musicLinkPlan";
import type { SongInfo } from "./songInfoPlan";
import { normalize } from "./songTitle";

/**
 * Finding an album's moving cover on Apple Music's public pages: which album is
 * the one, and where its page has the video. Pure; lib/movingCover.ts fetches.
 */

/** Where Apple keeps an album's moving cover: paths on mvod.itunes.apple.com, each an HLS playlist. */
export interface MovingCover {
	/** For wide screens. */
	square?: string;
	/** 3:4, for phones. */
	tall?: string;
}

export interface FoundAlbum {
	id: string;
	name: string;
	artists: string[];
}

/** Most albums whose page is looked at: the standard edition may have no moving cover where another has. */
const MAX_ALBUMS = 3;
/** What the brackets after an album's name may say for it to have the same cover. */
const EDITION = /deluxe|edition|expanded|version|remaster|bonus|complete|anniversary|explicit|feat/i;
const VIDEO = /^https:\/\/mvod\.itunes\.apple\.com(\/itunes-assets\/[\w/.-]+\.m3u8)$/;

interface Links {
	title?: unknown;
}
interface Section {
	items?: {
		contentDescriptor?: { kind?: unknown; identifiers?: { storeAdamID?: unknown } };
		titleLinks?: Links[];
		subtitleLinks?: Links[];
		videoArtwork?: unknown;
		tallVideoArtwork?: unknown;
	}[];
}

/** The parts of an Apple Music page. Throws when it is not laid out as known, so that it is not taken for "nothing there". */
function sectionsOf(html: string): Section[] {
	const page = scriptJson(html, "serialized-server-data") as { data?: { data?: { sections?: Section[] } }[] } | null;
	const sections = page?.data?.[0]?.data?.sections;
	if (!Array.isArray(sections)) throw new Error("Apple Music's page has an unknown shape");
	return sections;
}

/** The albums on a search page. */
export function readAlbums(html: string): FoundAlbum[] {
	const names = (links: Links[] | undefined) =>
		(links ?? []).flatMap(({ title }) => (typeof title === "string" ? [title] : []));
	return sectionsOf(html).flatMap(({ items }) =>
		(items ?? []).flatMap(({ contentDescriptor: about, titleLinks, subtitleLinks }) => {
			const id = about?.identifiers?.storeAdamID;
			const [name] = names(titleLinks);
			if (about?.kind !== "album" || typeof id !== "string" || !/^\d+$/.test(id) || !name) return [];
			return [{ id, name, artists: names(subtitleLinks) }];
		}),
	);
}

/** An album's name without "- Single" and which edition it is; null for a remix album and the like. */
function plainAlbum(name: string): string | null {
	const base = name.replace(/\s+-\s+(Single|EP)$/i, "");
	const brackets = [...base.matchAll(/[([（]([^)\]）]*)[)\]）]/g)].map((match) => match[1]!);
	if (brackets.some((text) => !EDITION.test(text))) return null;
	return base.replace(/\s*[([（][^)\]）]*[)\]）]/g, "").trim() || base;
}

/** The albums that are the song's, the one of just that name first. A wrong cover is worse than none. */
export function pickAlbums(albums: FoundAlbum[], info: SongInfo): FoundAlbum[] {
	const { album } = info;
	if (!album) return [];
	const known = new Set([info.artist, info.mainArtist, ...info.artistNames].map(normalize));
	const same = (name: string) => normalize(name.replace(/\s+-\s+(Single|EP)$/i, "")) === normalize(album);
	return albums
		.filter(({ name, artists }) => {
			const plain = plainAlbum(name);
			return (
				(same(name) || (plain !== null && normalize(plain) === normalize(plainAlbum(album) ?? album))) &&
				artists.some((artist) => normalize(artist) && known.has(normalize(artist)))
			);
		})
		.sort((a, b) => Number(same(b.name)) - Number(same(a.name)))
		.slice(0, MAX_ALBUMS);
}

function videoPath(artwork: unknown, name: string): string | undefined {
	const video = (artwork as { dictionary?: Record<string, { video?: unknown }> } | null)?.dictionary?.[name]?.video;
	return typeof video === "string" ? VIDEO.exec(video)?.[1] : undefined;
}

/** The moving cover on an album's page, or null when it has none. */
export function readMovingCover(html: string): MovingCover | null {
	// The album itself is the first thing on its page; further down are others
	const header = sectionsOf(html)[0]?.items?.[0];
	if (!header) throw new Error("Apple Music's album page has an unknown shape");
	const square = videoPath(header.videoArtwork, "motionDetailSquare");
	const tall = videoPath(header.tallVideoArtwork, "motionDetailTall");
	return square || tall ? { ...(square ? { square } : {}), ...(tall ? { tall } : {}) } : null;
}
