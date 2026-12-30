import { addedFont, removeFont } from "./addedFonts";
import { addedId, FAMILIES, type TitleFont } from "./logoFontPlan";
import { settingStore } from "./settingStore";

/**
 * What an admin set by hand for everyone: the font of an artist's song titles, in place of the one the model
 * chose, and the player's colour for an album, in place of the one its cover gives.
 */

interface Look {
	font?: TitleFont;
	/** "#rrggbb" */
	colour?: string;
	/** Whose it is, for whoever reads the file. */
	of: string;
	by: string;
}

/** By `artist:` or `album:` and its MusicBrainz id. */
const store = settingStore<Look>(`${process.cwd()}/data/looks.json`);
export const useLookFile = store.use;

type Who = { of: string; by: string };

/** Null for a font that is there no more. */
export const fontByHand = (artistId: string): TitleFont | null => known(store.get(`artist:${artistId}`).font ?? null);
export const colourByHand = (albumId: string | undefined): string | null => (albumId && store.get(`album:${albumId}`).colour) || null;

/** The font, unless it was one that an admin added and is there no more. */
export function known(font: TitleFont | null | undefined): TitleFont | null {
	const id = font && addedId(font.family);
	return font && (!id || addedFont(id)) ? font : null;
}

/** With null the model's choice counts again. */
export const setFont = (artistId: string, font: TitleFont | null, who: Who) => store.replace(`artist:${artistId}`, font ? { font, ...who } : {});
/** With null the cover's counts again. */
export const setColour = (albumId: string, colour: string | null, who: Who) => store.replace(`album:${albumId}`, colour ? { colour, ...who } : {});

/** The artists with a font by hand and the albums with a colour, by id, with their names. */
export function setByHand() {
	const [artists, albums] = [new Map<string, string>(), new Map<string, string>()];
	for (const [key, { font, colour, of }] of Object.entries(store.all())) {
		const [kind, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
		if (kind === "artist" && known(font)) artists.set(id, of ?? "");
		if (kind === "album" && colour) albums.set(id, of ?? "");
	}
	return { artists, albums };
}

/** How many artists have an added font by hand. */
export const usesOf = (id: string) => Object.values(store.all()).filter(({ font }) => font && addedId(font.family) === id).length;

/** Remove an added font, and take it from the artists that have it by hand. False when it is not there. */
export function dropFont(id: string): boolean {
	if (!removeFont(id)) return false;
	for (const [key, { font }] of Object.entries(store.all())) if (font && addedId(font.family) === id) store.replace(key, {});
	return true;
}

const within = (value: unknown, from: number, to: number): value is number => typeof value === "number" && value >= from && value <= to;

/** A font as the dashboard sends it, or undefined when it is none. */
export function readFont(value: unknown): TitleFont | undefined {
	const { family, weight, slant, spacing } = (value ?? {}) as Record<string, unknown>;
	if (typeof family !== "string" || !within(weight, 100, 900) || !within(slant, 0, 14) || !within(spacing, -0.1, 0.5)) return undefined;
	const font = { family, weight, slant, spacing } as TitleFont;
	return (FAMILIES as string[]).includes(family) || (addedId(family) && known(font)) ? font : undefined;
}

export const isColour = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
