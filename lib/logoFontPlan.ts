import { deflateSync, inflateSync } from "node:zlib";

/**
 * The font of a song's title beside its artist's logo. The language model looks at the logo and picks the kind
 * of font; how thick, slanted and far apart its letters are is measured, as small models misjudge that by eye.
 * Pure; lib/logoFont.ts asks.
 */

/** The fonts the model picks from, by names it knows, and what the dashboard is told: it has a font like each (its lib/title-font.ts). */
const FONTS = {
	Fraunces: { family: "serif", look: "soft, warm serif letters" },
	"Bodoni Moda": { family: "fashion", look: "serif letters with very thick and hair-thin strokes" },
	Cinzel: { family: "capitals", look: "classical Roman capitals, epic and solemn" },
	"Roboto Slab": { family: "slab", look: "sturdy letters with thick, square serifs" },
	"Special Elite": { family: "typewriter", look: "worn typewriter letters" },
	"Big Shoulders": { family: "tall", look: "tall, narrow, strong letters" },
	Unbounded: { family: "wide", look: "very wide, broad letters" },
	Oxanium: { family: "angular", look: "futuristic letters of straight lines and corners" },
	"Pixelify Sans": { family: "pixel", look: "blocky pixels of old video games" },
	Comfortaa: { family: "rounded", look: "thin, geometric letters with round ends" },
	Fredoka: { family: "bubbly", look: "fat, soft, bubbly letters, cute" },
	Limelight: { family: "deco", look: "art deco of the 1920s" },
	Monoton: { family: "neon", look: "letters of several parallel lines, like neon signs" },
	Shrikhand: { family: "retro", look: "fat, curvy, leaning letters of the 1970s" },
	"Grenze Gotisch": { family: "gothic", look: "medieval blackletter" },
	"Metal Mania": { family: "metal", look: "jagged letters with sharp spikes, for heavy metal" },
	"Permanent Marker": { family: "marker", look: "rough capitals written with a thick marker or brush" },
	"Great Vibes": { family: "calligraphy", look: "elegant calligraphy, flowing and joined, with swashes" },
	Caveat: { family: "handwriting", look: "casual handwriting with a pen" },
	// The dashboard's own, which the model does not know
	Helvetica: { family: "plain", look: "plain and neutral, when none of the others match" },
} as const;
export type Family = (typeof FONTS)[keyof typeof FONTS]["family"];
export const FAMILIES = Object.values(FONTS).map(({ family }) => family);

/** A font that an admin added (lib/addedFonts.ts), as the model is told of it. */
export interface MoreFont {
	id: string;
	name: string;
	look: string;
}
/** An added font in {@link TitleFont}'s `family`. */
export type AddedFamily = `added:${string}`;
export const addedId = (family: string) => (family.startsWith("added:") ? family.slice(6) : null);

/** How the song's title is set: the kind of font, its weight (100 to 900), degrees it leans to the right (0 to 14), and em between its letters. */
export interface TitleFont {
	family: Family | AddedFamily;
	weight: number;
	slant: number;
	spacing: number;
}

/** The request to an OpenAI-compatible server that has a model which sees pictures. Who the artist is helps it more than a sharper picture. */
export function fontRequest(model: string, png: Buffer, artist: string, genres: string[], more: MoreFont[] = []) {
	const fonts = [...Object.entries(FONTS).map(([name, { look }]) => ({ name, look })), ...more];
	// The one for when none matches goes last
	fonts.push(...fonts.splice(Object.keys(FONTS).length - 1, 1));
	const text = [
		`This is the logo of ${artist}${genres.length ? ` (${genres.join(", ")})` : ""}. Which font should their song titles have, to match the logo's letters and their music?`,
		fonts.map(({ name, look }) => `${name}: ${look}.`).join("\n"),
		"Answer with the name of the font only.",
	].join("\n");
	return {
		model,
		messages: [
			{
				role: "user",
				content: [
					{ type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } },
					{ type: "text", text },
				],
			},
		],
		temperature: 0,
		max_tokens: 16,
		chat_template_kwargs: { enable_thinking: false },
	};
}

/** The font in the server's reply. Throws when there is none. */
export function readFamily(reply: unknown, more: MoreFont[] = []): Family | AddedFamily {
	const content = (reply as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0]?.message?.content;
	const answer = typeof content === "string" ? content.toLowerCase() : "";
	const fonts: { name: string; family: Family | AddedFamily }[] = [
		...Object.entries(FONTS).map(([name, { family }]) => ({ name, family })),
		...more.map(({ id, name }) => ({ name, family: `added:${id}` as const })),
	];
	// The longest, as "Roboto" is in "Roboto Slab" too
	const named = fonts.filter(({ name }) => answer.includes(name.toLowerCase())).sort((a, b) => b.name.length - a.name.length)[0];
	if (!named) throw new Error("no font in the reply");
	return named.family;
}

/** What a stroke, or a gap between letters, as a share of the letters' height, is in the font. */
const WEIGHTS = [[0.05, 100], [0.07, 200], [0.13, 400], [0.18, 600], [0.24, 800], [0.28, 900]] as const;
const SPACINGS = [[0.2, 0], [0.4, 0.1], [0.7, 0.2], [0.9, 0.3]] as const;

/** Between the two steps that `share` lies between. */
function along(steps: readonly (readonly [number, number])[], share: number) {
	const next = steps.findIndex(([at]) => share <= at);
	if (next <= 0) return steps.at(next)![1];
	const [[from, low], [to, high]] = [steps[next - 1]!, steps[next]!];
	return low + ((share - from) / (to - from)) * (high - low);
}

/** Upright letters with stems this much thicker than their thin strokes, and not fat all over, nearly always have serifs. */
const looksSerif = ({ contrast, stroke, lean }: Lettering) => contrast >= 1.7 && stroke < 0.25 && Math.abs(lean) < 5;

/** Strokes this much thicker than the hairlines between them are what Bodoni Moda is known for. */
const HAIRLINES = 3;
/** Limelight is upright, and thick beside thin too, if less so. */
const DECO = 1.5;
/** Letters that the model takes others with serifs for, or the ones without a flourish that leans. */
const TAKEN_FOR_SERIF: string[] = ["plain", "wide", "tall", "calligraphy", "fashion", "deco"];

/** The font for a logo, from the kind that the model picked and what was measured. A small model does not see serifs, and calls such letters plain, wide, tall or, with a flourish, calligraphy. And it picks Bodoni Moda or Limelight for whatever looks expensive, so those have to fit. */
export function titleFont(picked: Family | AddedFamily, letters: Lettering): TitleFont {
	const serif = looksSerif(letters);
	const settings = fontLike(letters);
	if (serif && letters.contrast >= HAIRLINES && !addedId(picked)) return { family: "fashion", ...settings };
	if (serif && TAKEN_FOR_SERIF.includes(picked)) return { family: "serif", ...settings };
	const wrong = picked === "fashion" || (picked === "deco" && (letters.contrast < DECO || Math.abs(letters.lean) >= 5));
	return { family: wrong ? "plain" : picked, ...settings };
}

/** The settings of a font with strokes, slant and gaps like the logo's. */
export const fontLike = ({ stroke, lean, gap }: Lettering): Omit<TitleFont, "family"> => ({
	weight: Math.round(along(WEIGHTS, stroke) / 50) * 50,
	slant: Math.min(Math.max(lean, 0), 14),
	spacing: Math.round(along(SPACINGS, gap) * 50) / 50,
});

// ---- The picture ----

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Channels by PNG colour type: grey, colour, grey with alpha, colour with alpha. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };
const MAX_SIDE = 2_048;
/** Room around the logo (px). */
const AROUND = 30;
const DARK = 20;
const LIGHT = 255;

/** The number a row's filter took off a byte: whichever neighbour is nearest to what they add up to. */
function paeth(left: number, up: number, corner: number) {
	const [a, b, c] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)];
	return a <= b && a <= c ? left : b <= c ? up : corner;
}

/** The pixels of a PNG with 8 bits a channel, as Apple's are. Throws for any other. */
function decode(png: Buffer) {
	if (!png.subarray(0, 8).equals(SIGNATURE)) throw new Error("not a PNG");
	const parts: Buffer[] = [];
	for (let at = 8; at + 12 <= png.length; ) {
		const length = png.readUInt32BE(at);
		if (png.toString("latin1", at + 4, at + 8) === "IDAT") parts.push(png.subarray(at + 8, at + 8 + length));
		at += length + 12;
	}
	const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
	const channels = CHANNELS[png[25]!];
	if (png[24] !== 8 || !channels || png[28] !== 0) throw new Error("a kind of PNG that is not read");
	if (!width || !height || width > MAX_SIDE || height > MAX_SIDE) throw new Error("a PNG of an unlikely size");
	const row = width * channels;
	const data = inflateSync(Buffer.concat(parts), { maxOutputLength: (row + 1) * height });
	if (data.length < (row + 1) * height) throw new Error("a PNG that is cut off");
	const pixels = Buffer.alloc(row * height);
	for (let y = 0; y < height; y++) {
		const filter = data[y * (row + 1)];
		for (let x = 0; x < row; x++) {
			const at = y * row + x;
			const left = x >= channels ? pixels[at - channels]! : 0;
			const up = y ? pixels[at - row]! : 0;
			const corner = y && x >= channels ? pixels[at - row - channels]! : 0;
			const taken = filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : filter === 4 ? paeth(left, up, corner) : 0;
			pixels[at] = data[y * (row + 1) + 1 + x]! + taken;
		}
	}
	return { width, height, channels, pixels };
}

function crc32(data: Buffer) {
	let crc = ~0;
	for (const byte of data) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
	}
	return ~crc >>> 0;
}

function chunk(type: string, data: Buffer) {
	const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
	const [length, check] = [Buffer.alloc(4), Buffer.alloc(4)];
	length.writeUInt32BE(data.length);
	check.writeUInt32BE(crc32(body));
	return Buffer.concat([length, body, check]);
}

/**
 * A logo on a plain background that it stands out from, dark for a light one. Logos are see-through and mostly
 * white; the model's server drops the transparency, and Apple's own JPEGs of them are on white.
 */
export function onBackground(png: Buffer): Buffer {
	const { width, height, channels, pixels } = decode(png);
	const coloured = channels >= 3;
	const alphaAt = channels % 2 ? null : channels - 1;
	let [light, seen] = [0, 0];
	for (let at = 0; at < pixels.length; at += channels) {
		const alpha = alphaAt === null ? 255 : pixels[at + alphaAt]!;
		light += alpha * (coloured ? (pixels[at]! * 2 + pixels[at + 1]! * 5 + pixels[at + 2]!) / 8 : pixels[at]!);
		seen += alpha;
	}
	const ground = seen && light / seen < 90 ? LIGHT : DARK;
	const [w, h] = [width + AROUND * 2, height + AROUND * 2];
	const row = w * 3 + 1;
	const out = Buffer.alloc(row * h, ground);
	for (let y = 0; y < h; y++) out[y * row] = 0;
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const from = (y * width + x) * channels;
			const to = (y + AROUND) * row + 1 + (x + AROUND) * 3;
			const alpha = (alphaAt === null ? 255 : pixels[from + alphaAt]!) / 255;
			for (let i = 0; i < 3; i++) out[to + i] = Math.round(pixels[from + (coloured ? i : 0)]! * alpha + ground * (1 - alpha));
		}
	const header = Buffer.alloc(13);
	header.writeUInt32BE(w, 0);
	header.writeUInt32BE(h, 4);
	header.set([8, 2, 0, 0, 0], 8);
	return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(out)), chunk("IEND", Buffer.alloc(0))]);
}

// ---- Its letters ----

/** How a logo's letters are drawn: the thickness of their strokes and the room between them as shares of their height, degrees they lean, and how much thicker their stems are than their thin strokes. */
export interface Lettering {
	stroke: number;
	lean: number;
	gap: number;
	contrast: number;
}

/** Leaning further than this is a drawing, no letters (degrees). */
const MAX_LEAN = 24;

/** How long each stretch of ink is along a line, added to `into`. A single pixel is only an edge. */
function runs(length: number, ink: (at: number) => number, into: number[]) {
	let run = 0;
	for (let at = 0; at <= length; at++) {
		if (at < length && ink(at) > 0.5) run++;
		else {
			if (run > 1) into.push(run);
			run = 0;
		}
	}
}

/** Measures the letters of a logo. Null when it is empty. */
export function measure(png: Buffer): Lettering | null {
	const { width, height, channels, pixels } = decode(png);
	const alphaAt = channels % 2 ? 0 : channels - 1;
	const ink = (x: number, y: number) => (x < 0 || y < 0 || x >= width || y >= height ? 0 : pixels[(y * width + x) * channels + alphaAt]! / 255);
	const rows = Array.from({ length: height }, (_, y) => {
		let sum = 0;
		for (let x = 0; x < width; x++) sum += ink(x, y);
		return sum;
	});
	const most = Math.max(...rows);
	if (!most) return null;
	// Where most of the letters are: not the tails and flourishes that reach out above and below, and of names in two lines the taller one
	let [top, tall] = [0, 0];
	let first = -1;
	for (let y = 0, last = 0; y <= height; y++) {
		if (y < height && rows[y]! > most * 0.35) {
			if (first < 0) first = y;
			last = y;
		}
		if (first < 0 || (y < height && rows[y]! > most * 0.01)) continue;
		if (last - first >= tall) [top, tall] = [first, last - first + 1];
		first = -1;
	}
	let [area, outline] = [0, 0];
	for (let y = top; y < top + tall; y++)
		for (let x = 0; x <= width; x++) {
			area += ink(x, y);
			outline += Math.abs(ink(x, y) - ink(x - 1, y)) + (y > top ? Math.abs(ink(x, y) - ink(x, y - 1)) : 0);
		}
	// Set upright again, stems stand in few columns and leave the others empty
	let best = { sharp: 0, lean: 0, columns: [] as number[] };
	for (let lean = -MAX_LEAN; lean <= MAX_LEAN; lean++) {
		const shear = Math.tan((lean * Math.PI) / 180);
		const columns = new Array<number>(width + tall).fill(0);
		for (let y = 0; y < tall; y++)
			for (let x = 0; x < width; x++) {
				const at = Math.round(x + (y - tall / 2) * shear + tall / 2);
				columns[at] = (columns[at] ?? 0) + ink(x, top + y);
			}
		const sharp = columns.reduce((sum, count) => sum + count * count, 0);
		// Upright unless another is clearly better
		if (sharp * (lean ? 1 : 1.03) > best.sharp) best = { sharp: sharp * (lean ? 1 : 1.03), lean, columns };
	}
	// Empty columns between letters
	const gaps: number[] = [];
	let empty = 0;
	let begun = false;
	for (const count of best.columns) {
		if (count < tall * 0.02) empty++;
		else {
			if (begun && empty) gaps.push(empty);
			[begun, empty] = [true, 0];
		}
	}
	gaps.sort((a, b) => a - b);
	// Along the rows it goes through stems, along the columns through bars and serifs
	const across: number[] = [];
	const down: number[] = [];
	for (let y = top; y < top + tall; y++) runs(width, (x) => ink(x, y), across);
	for (let x = 0; x < width; x++) runs(tall, (y) => ink(x, top + y), down);
	across.sort((a, b) => a - b);
	down.sort((a, b) => a - b);
	const contrast = (across[across.length >> 1] ?? 1) / (down[down.length >> 2] ?? 1);
	return { contrast, stroke: (2 * area) / (outline * 0.8) / tall, lean: best.lean, gap: (gaps[gaps.length >> 1] ?? 0) / tall };
}
