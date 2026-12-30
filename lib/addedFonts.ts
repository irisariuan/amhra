import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bytesOf, facesOf, FONT_ID, isFontFile, type Listed, readList, readTags, searchList, styleSheet, unpack, weightsOf } from "./addedFontPlan";
import { logger } from "./log/logger";
import type { MoreFont } from "./logoFontPlan";
import { settingStore } from "./settingStore";

/**
 * Fonts for song titles that an admin added on the dashboard, from Google Fonts or Fontsource, on top of those
 * the dashboard has itself (lib/logoFontPlan.ts). A font's files are fetched once, from Fontsource's packages on
 * npm, which have Google's too, and are kept in data/fonts/: whoever looks at the player gets them from here, so
 * neither Google nor Fontsource ever sees them. docs/SONG_INFO.md.
 */

const log = logger("dashboard");

const LIST = "https://api.fontsource.org/v1/fonts";
/** How Google itself describes its fonts. */
const TAGS = "https://raw.githubusercontent.com/google/fonts/main/tags/all/families.csv";
const NPM = "https://registry.npmjs.org";
const TIMEOUT_MS = 20_000;
const LIST_TTL = 24 * 60 * 60 * 1000;
/** A font for Japanese has some 7 MB, or 36 in all weights */
const MAX_PACKAGE = 60 * 1024 * 1024;
const MAX_UNPACKED = 120 * 1024 * 1024;
const MAX_KEPT = 25 * 1024 * 1024;
/** The model reads all of them for each logo, and a small one picks worse from many. */
export const MAX_FONTS = 24;
export const MAX_LOOK = 120;

export interface AddedFont {
	name: string;
	/** Its package on npm, for the files to be fetched again should they be lost. */
	from: string;
	version: string;
	category: string;
	languages: string[];
	/** All between the two of a variable one, else each. */
	weights: number[];
	variable: boolean;
	italic: boolean;
	bytes: number;
	/** What the model is told of it. */
	look: string;
	by: string;
	addedAt: number;
}

/** Why a font could not be added or changed. */
export class FontRefused extends Error {
	constructor(readonly reason: "unknown" | "full" | "there" | "unreachable" | "unusable") {
		super(reason);
	}
}

const store = settingStore<AddedFont>(`${process.cwd()}/data/addedFonts.json`);
let folder = `${process.cwd()}/data/fonts`;

/** Keep them elsewhere, for tests. */
export function useAddedFonts(dir: string) {
	store.use(join(dir, "addedFonts.json"));
	folder = join(dir, "fonts");
	list = null;
}

export const addedFonts = () => store.all() as Record<string, AddedFont>;
/** Only what was added, not what every object has, such as "constructor". */
export function addedFont(id: string): AddedFont | null {
	const all = addedFonts();
	return Object.hasOwn(all, id) ? all[id]! : null;
}
/** They as the model picks from them. */
export const fontsForModel = (): MoreFont[] => Object.entries(addedFonts()).map(([id, { name, look }]) => ({ id, name, look }));

// ---- Finding one ----

let list: { at: number; fonts: Listed[] } | null = null;

async function get(url: string): Promise<Response> {
	const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
	if (response.ok) return response;
	await response.body?.cancel();
	if (response.status === 404) throw new FontRefused("unknown");
	throw new Error(`${new URL(url).host} answered ${response.status}`);
}

/** `ask`, with whatever goes wrong on the way as {@link FontRefused}. */
async function reach<T>(what: string, ask: () => Promise<T>): Promise<T> {
	try {
		return await ask();
	} catch (error) {
		if (error instanceof FontRefused) throw error;
		log.warn(`Could not ${what}`, { error });
		throw new FontRefused("unreachable");
	}
}

async function allFonts(): Promise<Listed[]> {
	if (list && Date.now() - list.at < LIST_TTL) return list.fonts;
	return reach("get the list of fonts", async () => {
		// Without the tags a font is only found by its name, and the model is told less
		const [answer, tags] = await Promise.all([get(LIST).then((page) => page.json()), get(TAGS).then((page) => page.text()).catch(() => "")]);
		const fonts = readList(answer, readTags(tags));
		list = { at: Date.now(), fonts };
		return fonts;
	});
}

/** Fonts to add, by name or style. */
export const searchFonts = async (text: string, max = 30) => searchList(await allFonts(), text, max);

/** A font's own name written in it, as a small file, to show it before it is added; null for one that Google does not have. */
export async function fontSample(id: string): Promise<Buffer | null> {
	const font = (await allFonts()).find((one) => one.id === id);
	if (!font?.google) return null;
	return reach("get a sample of a font", async () => {
		const css = await (await get(`https://fonts.googleapis.com/css2?${new URLSearchParams({ family: font.name, text: font.name })}`)).text();
		const file = /url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/.exec(css)?.[1];
		return file ? Buffer.from(await (await get(file)).arrayBuffer()) : null;
	});
}

// ---- Fetching one ----

interface Package {
	version: string;
	dist: { tarball: string; integrity: string };
}

/** Its files, checked against what npm says they are. */
async function fetchPackage(name: string, version: string) {
	const { version: found, dist } = (await (await get(`${NPM}/${name}/${version}`)).json()) as Package;
	if (!dist.tarball.startsWith(`${NPM}/`) || !/^\d[\w.+-]*$/.test(found)) throw new Error("npm answered in an unknown shape");
	const response = await get(dist.tarball);
	if (Number(response.headers.get("content-length") ?? 0) > MAX_PACKAGE) {
		await response.body?.cancel();
		throw new FontRefused("unusable");
	}
	const tgz = Buffer.from(await response.arrayBuffer());
	if (`sha512-${createHash("sha512").update(tgz).digest("base64")}` !== dist.integrity) throw new Error("the package is not what npm says it is");
	return { version: found, tgz };
}

/** Put its files in the folder, all or none. */
function save(id: string, tgz: Buffer) {
	try {
		const files = unpack(tgz, MAX_UNPACKED);
		const faces = facesOf(files, MAX_KEPT);
		const dir = join(folder, id);
		rmSync(`${dir}.new`, { recursive: true, force: true });
		mkdirSync(`${dir}.new`, { recursive: true });
		for (const { file } of faces) writeFileSync(join(`${dir}.new`, file), files.get(`files/${file}`)!);
		writeFileSync(join(`${dir}.new`, "font.css"), styleSheet(id, faces));
		rmSync(dir, { recursive: true, force: true });
		renameSync(`${dir}.new`, dir);
		return { faces, bytes: bytesOf(files, faces) };
	} catch (error) {
		log.warn(`The font ${id} cannot be used`, { error });
		throw new FontRefused("unusable");
	}
}

const adding = new Set<string>();

/** Fetch a font of Fontsource's list and have it from now on. Throws {@link FontRefused}. */
export async function addFont(id: string, by: string): Promise<AddedFont> {
	if (addedFont(id) || adding.has(id)) throw new FontRefused("there");
	if (Object.keys(addedFonts()).length + adding.size >= MAX_FONTS) throw new FontRefused("full");
	adding.add(id);
	try {
		const font = (await allFonts()).find((one) => one.id === id);
		if (!font) throw new FontRefused("unknown");
		const names = [...(font.variable ? [`@fontsource-variable/${id}`] : []), `@fontsource/${id}`];
		const { from, version, tgz } = await reach("fetch a font", async () => {
			for (const from of names)
				try {
					return { from, ...(await fetchPackage(from, "latest")) };
				} catch (error) {
					// A few variable ones have only the other package
					if (!(error instanceof FontRefused && error.reason === "unknown") || from === names.at(-1)) throw error;
				}
			throw new FontRefused("unknown");
		});
		const { faces, bytes } = save(id, tgz);
		const { name, category, languages, look } = font;
		const variable = faces.some(({ weight }) => weight.includes(" "));
		return store.set(id, { name, from, version, category, languages, weights: weightsOf(faces), variable, italic: faces.some(({ italic }) => italic), bytes, look: look.slice(0, MAX_LOOK), by, addedAt: Date.now() }) as AddedFont;
	} finally {
		adding.delete(id);
	}
}

/** Tell the model something else of it. */
export function describeFont(id: string, look: string): AddedFont | null {
	return addedFont(id) ? (store.set(id, { look }) as AddedFont) : null;
}

/** False when it is not there. lib/looks.ts sees to the artists that had it. */
export function removeFont(id: string): boolean {
	if (!addedFont(id)) return false;
	store.replace(id, {});
	rmSync(join(folder, id), { recursive: true, force: true });
	return true;
}

/** A file of an added font, or its style sheet "font.css"; null when it has none of that name. Files that were lost are fetched again. */
export async function fontFile(id: string, file: string): Promise<Buffer | null> {
	const font = FONT_ID.test(id) ? addedFont(id) : null;
	if (!font || !(file === "font.css" || isFontFile(file))) return null;
	const path = join(folder, id, file);
	if (!existsSync(join(folder, id)) && !adding.has(id)) {
		adding.add(id);
		try {
			save(id, (await reach("fetch a font again", () => fetchPackage(font.from, font.version))).tgz);
		} finally {
			adding.delete(id);
		}
	}
	return existsSync(path) ? readFileSync(path) : null;
}
