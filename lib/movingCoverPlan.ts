import { scriptJson } from "./musicLinkPlan";
import { looksAltered, type SongInfo } from "./songInfoPlan";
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

/** What there is to show of an album, the standard edition's first. Those that look the same are in here once. */
export interface AlbumCovers {
	moving: MovingCover[];
	/** The normal covers: paths of pictures on is1-ssl.mzstatic.com, to which a size is added. */
	still: string[];
}

/** An artist's name as they draw it themselves, on a see-through background. */
export interface ArtistLogo {
	/** A picture on is1-ssl.mzstatic.com, to which a size is added. */
	path: string;
	/** Its full size in pixels. */
	width: number;
	height: number;
}

/** Where an artist's page is. */
export interface AppleArtist {
	store: string;
	id: string;
}

export interface FoundAlbum {
	id: string;
	name: string;
	artists: string[];
}

/** Most albums whose page is looked at. Many are there twice, with and without explicit words. */
const MAX_ALBUMS = 6;
/** Most releases of a single song whose page is looked at. */
const MAX_RELEASES = 5;
/** What the brackets after a song's name may say for it to be the same recording. */
const SAME_SONG = /^\s*(feat|ft|featuring|with|explicit|clean|from)\b/i;
/** What stands after a release's name that is no part of it. "The 1st Album" and "The 2nd Mini Album" are common in Korea. */
const KIND = /\s+-\s+(Single|EP|The \d+(?:st|nd|rd|th)(?: (?:Mini|Full))? Album)$/i;
/** What the brackets after an album's name may say for it to have the same cover. */
const EDITION = /deluxe|edition|expanded|extended|version|remaster|bonus|complete|anniversary|explicit|feat|soundtrack|motion picture/i;
const PICTURE = /^https:\/\/is\d-ssl\.mzstatic\.com(\/image\/thumb\/[\w/.-]+)\/\{w\}x\{h\}bb\.\{f\}$/;
/** An artist's pictures leave open how they are cut, too. */
const LOGO = /^https:\/\/is\d-ssl\.mzstatic\.com(\/image\/thumb\/[\w/.-]+)\/\{w\}x\{h\}(?:\{c\}|bb)\.\{f\}$/;
/** Largest side of a logo that is believed; the largest seen was 15,000. */
const MAX_LOGO_SIDE = 50_000;
/** How far apart two covers' colours (0 to 255) may be for them to be the same picture. */
const SAME_COLOUR = 24;
const VIDEO = /^https:\/\/mvod\.itunes\.apple\.com(\/itunes-assets\/[\w/.-]+\.m3u8)$/;

interface Links {
	title?: unknown;
	segue?: { destination?: { contentDescriptor?: { kind?: unknown; identifiers?: { storeAdamID?: unknown } } } };
}
interface Section {
	items?: {
		contentDescriptor?: { kind?: unknown; url?: unknown; identifiers?: { storeAdamID?: unknown } };
		title?: unknown;
		titleLinks?: Links[];
		subtitleLinks?: Links[];
		artwork?: unknown;
		videoArtwork?: unknown;
		tallVideoArtwork?: unknown;
		artistLogo?: unknown;
	}[];
}

/** The parts of an Apple Music page. Throws when it is not laid out as known, so that it is not taken for "nothing there". */
function sectionsOf(html: string): Section[] {
	const page = scriptJson(html, "serialized-server-data") as { data?: { data?: { sections?: Section[] } }[] } | null;
	const sections = page?.data?.[0]?.data?.sections;
	if (!Array.isArray(sections)) throw new Error("Apple Music's page has an unknown shape");
	return sections;
}

/** A song on a search page, with the album or single it is on there. */
export interface FoundSong {
	title: string;
	artists: string[];
	album: string;
}

const namesIn = (links: Links[] | undefined) => (links ?? []).flatMap(({ title }) => (typeof title === "string" ? [title] : []));

/** The songs on a search page: each release of one has its own. */
export function readSongs(html: string): FoundSong[] {
	return sectionsOf(html).flatMap(({ items }) =>
		(items ?? []).flatMap(({ contentDescriptor: about, title, subtitleLinks }) => {
			const album = typeof about?.url === "string" ? /\/album\/(?:[^/?]+\/)?(\d+)\?/.exec(about.url)?.[1] : undefined;
			return about?.kind === "song" && typeof title === "string" && album ? [{ title, artists: namesIn(subtitleLinks), album }] : [];
		}),
	);
}

/** A name to compare with others. One of only signs, such as "÷" and "=", which are two albums, stays as it is. */
const key = (name: string) => normalize(name) || name.normalize("NFKC").trim();

/** Whether a name is that of the song, guests and the film it is from aside. */
function sameSong(name: string, info: SongInfo) {
	const plain = (title: string) => key(title.replace(/\s*[([]([^)\]]*)[)\]]/g, (all, text: string) => (SAME_SONG.test(text) ? "" : all)));
	return plain(name) === plain(info.title);
}

/** The albums and singles a song is on, by Apple's ids. Not those with a remix or a live take of it. */
export function releasesOf(songs: FoundSong[], info: SongInfo): string[] {
	const known = knownNames(info);
	const fitting = songs.filter(({ title, artists }) => sameSong(title, info) && artists.some((artist) => known.has(normalize(artist))));
	return [...new Set(fitting.map(({ album }) => album))].slice(0, MAX_RELEASES);
}

/** Those of a song's releases that are its own: by the artist, and named after it. The cover of a collection of hits is not the song's, even if the artist made it. */
export function ownReleases(albums: ShownAlbum[], info: SongInfo): ShownAlbum[] {
	return albums.filter((album) => artistOf([album], info) !== null && sameSong(album.name.replace(KIND, ""), info) && !looksAltered(album.name));
}

/** The albums on a search page. */
export function readAlbums(html: string): FoundAlbum[] {
	return sectionsOf(html).flatMap(({ items }) =>
		(items ?? []).flatMap(({ contentDescriptor: about, titleLinks, subtitleLinks }) => {
			const id = about?.identifiers?.storeAdamID;
			const [name] = namesIn(titleLinks);
			if (about?.kind !== "album" || typeof id !== "string" || !/^\d+$/.test(id) || !name) return [];
			return [{ id, name, artists: namesIn(subtitleLinks) }];
		}),
	);
}

/** What a name like "NewJeans 1st EP 'New Jeans'" has in quotes. */
const quoted = (name: string) => /\b(?:EP|Album|Single)\s+['‘"“](.+)['’"”]$/i.exec(name)?.[1];

/** An album's name without "- Single" and which edition it is; null for a remix album and the like. */
function plainAlbum(name: string): string | null {
	const base = name.replace(KIND, "");
	const brackets = [...base.matchAll(/[([（]([^)\]）]*)[)\]）]/g)].map((match) => match[1]!);
	if (brackets.some((text) => !EDITION.test(text))) return null;
	return base.replace(/\s*[([（][^)\]）]*[)\]）]/g, "").trim() || base;
}

/** Every name a song's artist goes by, to compare with. */
const knownNames = (info: SongInfo) => new Set([info.artist, info.mainArtist, ...info.artistNames].map(normalize).filter(Boolean));

/** The albums that are the song's, the one of just that name first. A wrong cover is worse than none. */
export function pickAlbums(albums: FoundAlbum[], info: SongInfo): FoundAlbum[] {
	const { album } = info;
	if (!album) return [];
	const known = knownNames(info);
	const same = (name: string) => [name.replace(KIND, ""), quoted(name)].some((one) => one && key(one) === key(album));
	return albums
		.filter(({ name, artists }) => {
			const plain = plainAlbum(name);
			return (
				(same(name) || (plain !== null && key(plain) === key(plainAlbum(album) ?? album))) &&
				artists.some((artist) => known.has(normalize(artist)))
			);
		})
		.sort((a, b) => Number(same(b.name)) - Number(same(a.name)))
		.slice(0, MAX_ALBUMS);
}

/** A picture as Apple describes it: with the colours it goes with, which tell pictures apart without fetching them. */
interface Artwork {
	url?: unknown;
	width?: unknown;
	height?: unknown;
	bgColor?: unknown;
	textColor1?: unknown;
}
interface VideoArtwork {
	dictionary?: Record<string, { video?: unknown; previewFrame?: Artwork }>;
}

function videoPath(artwork: unknown, name: string): string | undefined {
	const video = (artwork as VideoArtwork | null)?.dictionary?.[name]?.video;
	return typeof video === "string" ? VIDEO.exec(video)?.[1] : undefined;
}

/** Its colours as numbers from 0 to 255; empty when Apple does not say them. */
function coloursOf(picture: Artwork | undefined): number[] {
	const colours = [picture?.bgColor, picture?.textColor1];
	if (!colours.every((colour) => typeof colour === "string" && /^[0-9a-f]{6}$/i.test(colour))) return [];
	return (colours as string[]).flatMap((colour) => [0, 2, 4].map((at) => Number.parseInt(colour.slice(at, at + 2), 16)));
}

const alike = (a: number[], b: number[]) => a.length > 0 && a.length === b.length && a.every((value, i) => Math.abs(value - b[i]!) <= SAME_COLOUR);

/** What an album's page shows of it. */
export interface ShownAlbum {
	name: string;
	moving: MovingCover | null;
	movingColours: number[];
	still: string | null;
	stillColours: number[];
	/** Who it is by, those that have a page. */
	artists: { id: string; name: string }[];
}

export function readAlbum(html: string): ShownAlbum {
	// The album itself is the first thing on its page; further down are others
	const header = sectionsOf(html)[0]?.items?.[0];
	if (!header) throw new Error("Apple Music's album page has an unknown shape");
	const square = videoPath(header.videoArtwork, "motionDetailSquare");
	const tall = videoPath(header.tallVideoArtwork, "motionDetailTall");
	const picture = (header.artwork as { dictionary?: Artwork } | null | undefined)?.dictionary;
	return {
		name: typeof header.title === "string" ? header.title : "",
		moving: square || tall ? { ...(square ? { square } : {}), ...(tall ? { tall } : {}) } : null,
		movingColours: coloursOf((header.videoArtwork as VideoArtwork | null | undefined)?.dictionary?.motionDetailSquare?.previewFrame),
		still: typeof picture?.url === "string" ? (PICTURE.exec(picture.url)?.[1] ?? null) : null,
		stillColours: coloursOf(picture),
		artists: (header.subtitleLinks ?? []).flatMap(({ title, segue }) => {
			const about = segue?.destination?.contentDescriptor;
			const id = about?.identifiers?.storeAdamID;
			// Found by the album, as another artist may have the same name
			return typeof title === "string" && typeof id === "string" && /^\d+$/.test(id) && (about?.kind ?? "artist") === "artist" ? [{ id, name: title }] : [];
		}),
	};
}

/** Apple's id of the main artist of a song, from the pages of its albums; null when none of them says. */
export function artistOf(albums: Pick<ShownAlbum, "artists">[], info: SongInfo): string | null {
	const artists = albums.flatMap((album) => album.artists);
	const called = (names: string[]) => {
		const known = new Set(names.map(normalize).filter(Boolean));
		return artists.find(({ name }) => known.has(normalize(name)))?.id;
	};
	// With others beside them, the other names may be those of the others
	return called([info.mainArtist]) ?? (info.artist === info.mainArtist ? called(info.artistNames) : null) ?? null;
}

/** The logo on an artist's page; null when they have none. */
export function readLogo(html: string): ArtistLogo | null {
	const header = sectionsOf(html)[0]?.items?.[0];
	if (!header) throw new Error("Apple Music's artist page has an unknown shape");
	const { url, width, height } = (header.artistLogo as { dictionary?: Artwork } | null | undefined)?.dictionary ?? {};
	const path = typeof url === "string" ? LOGO.exec(url)?.[1] : undefined;
	const side = (value: unknown): value is number => typeof value === "number" && value >= 1 && value <= MAX_LOGO_SIDE;
	return path && !path.includes("..") && side(width) && side(height) ? { path, width, height } : null;
}

/** The covers of an album's editions, each that looks different once. */
export function coversOf(albums: Omit<ShownAlbum, "artists" | "name">[]): AlbumCovers {
	const unlike = (all: typeof albums, key: "moving" | "still", colours: "movingColours" | "stillColours") =>
		all.filter((album, i) => {
			const own = JSON.stringify(album[key]);
			return album[key] && !all.slice(0, i).some((other) => JSON.stringify(other[key]) === own || (other[key] && alike(other[colours], album[colours])));
		});
	return {
		moving: unlike(albums, "moving", "movingColours").map((album) => album.moving!),
		still: unlike(albums, "still", "stillColours").map((album) => album.still!),
	};
}
