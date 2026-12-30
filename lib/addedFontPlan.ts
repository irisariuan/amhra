import { gunzipSync } from "node:zlib";

/**
 * Fonts that an admin adds while the bot runs: reading Fontsource's list of fonts (Google's are all in it),
 * finding one by its name or style, and taking a font's files out of its package. Pure; lib/addedFonts.ts asks.
 */

/** A font in Fontsource's list. */
export interface Listed {
	id: string;
	name: string;
	category: string;
	/** Which writing systems it has: "latin", "japanese"... */
	languages: string[];
	variable: boolean;
	/** From Google Fonts, rather than Fontsource alone. */
	google: boolean;
	/** What it looks like, in English: for the search and the model. */
	look: string;
}

/** One file of a font: the characters of one part of it, in one weight or all. */
export interface Face {
	file: string;
	/** "400", or "100 900" for all between. */
	weight: string;
	italic: boolean;
	/** The characters it has, as CSS writes them; null for all. */
	range: string | null;
}

/** An id is part of a package's name, an address and a folder. */
export const FONT_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const FILE = /^[\w-]+\.woff2$/;
export const isFontFile = (name: string) => FILE.test(name);

// ---- The list ----

const KINDS: Record<string, string> = { "sans-serif": "sans serif", serif: "serif", display: "display", handwriting: "handwritten", monospace: "monospace" };
/** Tags that say nothing of how it looks. */
const OTHER_TAGS = /^\/(Quality|Purpose|Seasonal)\//;
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : []);

/** What Google's tags (`Family,axes,/Group/Tag,score` a line) say of each font: its strongest ones. */
export function readTags(csv: string): Map<string, string[]> {
	const found = new Map<string, Map<string, number>>();
	for (const line of csv.split("\n")) {
		const [name, tag, score] = /^"?([^",]+)"?,.*?,?(\/[^,]+),([\d.]+)\s*$/.exec(line)?.slice(1) ?? [];
		if (!name || !tag || OTHER_TAGS.test(tag) || Number(score) < 50) continue;
		const own = found.get(name) ?? new Map<string, number>();
		const word = tag.split("/").at(-1)!.toLowerCase();
		own.set(word, Math.max(own.get(word) ?? 0, Number(score)));
		found.set(name, own);
	}
	return new Map([...found].map(([name, tags]) => [name, [...tags].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([word]) => word)]));
}

/** Fontsource's answer, without what is no font for words. Throws when it is of an unknown shape. */
export function readList(answer: unknown, tags: Map<string, string[]> = new Map()): Listed[] {
	if (!Array.isArray(answer)) throw new Error("the list of fonts has an unknown shape");
	return answer.flatMap((font: Record<string, unknown> | null) => {
		const { id, family, category, variable, type } = font ?? {};
		if (typeof id !== "string" || !FONT_ID.test(id) || typeof family !== "string" || typeof category !== "string" || !KINDS[category]) return [];
		const words = tags.get(family) ?? [];
		return [{ id, name: family.slice(0, 80), category, languages: strings(font!.subsets), variable: variable === true, google: type === "google", look: `${words.length ? `${words.join(", ")} ` : ""}${KINDS[category]} letters` }];
	});
}

/** Those that have every word in their name or look, the ones that begin with it first. */
export function searchList(list: Listed[], text: string, max: number): Listed[] {
	const wanted = text.toLowerCase().trim();
	const words = wanted.split(/\s+/).filter(Boolean);
	if (!words.length) return [];
	const score = ({ name, look }: Listed) => {
		const own = name.toLowerCase();
		if (own === wanted) return 4;
		if (own.startsWith(wanted)) return 3;
		if (words.every((word) => own.includes(word))) return 2;
		return words.every((word) => own.includes(word) || look.includes(word)) ? 1 : 0;
	};
	return list
		.map((font) => ({ font, score: score(font) }))
		.filter(({ score }) => score)
		.sort((a, b) => b.score - a.score || a.font.name.localeCompare(b.font.name))
		.slice(0, max)
		.map(({ font }) => font);
}

// ---- A package ----

/** The files in a .tgz, by name, without "package/". Throws when it is none, or larger than `max` bytes unpacked. */
export function unpack(tgz: Buffer, max: number): Map<string, Buffer> {
	const tar = gunzipSync(tgz, { maxOutputLength: max });
	const files = new Map<string, Buffer>();
	const text = (from: number, length: number) => tar.toString("latin1", from, from + length).replace(/\0.*$/s, "");
	for (let at = 0; at + 512 <= tar.length && tar[at]; ) {
		const size = Number.parseInt(text(at + 124, 12).trim() || "0", 8);
		if (!Number.isFinite(size) || size < 0 || at + 512 + size > tar.length) throw new Error("a package that is cut off");
		const kind = text(at + 156, 1);
		if (kind === "" || kind === "0") files.set(text(at, 100).replace(/^package\//, ""), tar.subarray(at + 512, at + 512 + size));
		at += 512 + Math.ceil(size / 512) * 512;
	}
	return files;
}

/** The files that a style sheet of Fontsource's names. What does not look as expected is left out, as it goes into our own. */
export function readFaces(css: string): Face[] {
	return [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].flatMap(([, body = ""]) => {
		const value = (name: string) => new RegExp(`(?:^|[;\\s])${name}:\\s*([^;]+)`).exec(body)?.[1]?.trim() ?? "";
		const file = /url\(\s*["']?\.\/files\/([^"')]+)/.exec(body)?.[1] ?? "";
		const weight = value("font-weight");
		const range = value("unicode-range");
		if (!FILE.test(file) || !/^\d{1,4}( \d{1,4})?$/.test(weight) || !/^[U+0-9A-F?,\s-]*$/i.test(range)) return [];
		return [{ file, weight, italic: value("font-style") === "italic", range: range || null }];
	});
}

const text = (files: Map<string, Buffer>, name: string) => files.get(name)?.toString("utf8") ?? "";

/**
 * Which files of a font a title needs: all weights and italics, in all languages, but of a variable one no other
 * settings. Of a font so large that this comes to more than `max` bytes, only the regular and bold ones.
 */
export function facesOf(files: Map<string, Buffer>, max: number): Face[] {
	const sheets = [...files.keys()].filter((name) => /^(wght|\d+)(-italic)?\.css$/.test(name));
	const read = (names: string[]) => names.flatMap((name) => readFaces(text(files, name))).filter(({ file }) => files.has(`files/${file}`));
	let faces = read(sheets.length ? sheets : ["index.css"]);
	if (bytesOf(files, faces) > max) faces = faces.filter(({ weight, italic }) => !italic && (weight.includes(" ") || weight === "400" || weight === "700"));
	if (!faces.length || bytesOf(files, faces) > max) throw new Error(faces.length ? "the font is too large" : "no font in the package");
	return faces;
}

export const bytesOf = (files: Map<string, Buffer>, faces: Face[]) => [...new Set(faces.map(({ file }) => file))].reduce((sum, file) => sum + (files.get(`files/${file}`)?.length ?? 0), 0);

/** The weights it has: the ends of a variable one's, or each. */
export function weightsOf(faces: Face[]): number[] {
	return [...new Set(faces.flatMap(({ weight }) => weight.split(" ").map(Number)))].sort((a, b) => a - b);
}

/** The font's name in style sheets. */
export const cssName = (id: string) => `amhra-${id}`;

/** Our own style sheet for it, next to the files. */
export const styleSheet = (id: string, faces: Face[]) =>
	faces
		.map(({ file, weight, italic, range }) =>
			`@font-face{font-family:"${cssName(id)}";font-style:${italic ? "italic" : "normal"};font-weight:${weight};font-display:swap;src:url(${file}) format("woff2")${range ? `;unicode-range:${range}` : ""}}`)
		.join("\n");
