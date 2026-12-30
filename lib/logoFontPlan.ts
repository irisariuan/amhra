import { deflateSync, inflateSync } from "node:zlib";
import z from "zod";

/**
 * Showing an artist's logo to the language model, so that it chooses how the song's title is set beside it:
 * what it is asked, what its answer may be, and the picture. Pure; lib/logoFont.ts asks.
 */

/** How the song's title is set: the variable font's weight, degrees it leans to the right, and em between its letters. */
export const TITLE_FONT = z.object({
	weight: z.number().int().min(100).max(900),
	slant: z.number().int().min(0).max(14),
	spacing: z.number().min(-0.05).max(0.3),
});
export type TitleFont = z.infer<typeof TITLE_FONT>;

export const FONT_PROMPT = [
	"This is the logo of a music artist. The title of their song is set in a plain sans-serif variable font near it.",
	"Choose the font settings so that the title goes well with the logo.",
	"weight: 100 for hairline strokes, 400 for normal, 900 for very thick strokes.",
	"slant: degrees the letters lean to the right, 0 if they stand upright.",
	"spacing: extra room between letters in em, 0 is normal, negative is tight, 0.3 is very wide.",
	"Answer in JSON.",
].join(" ");

/** The request to an OpenAI-compatible server that has a model which sees pictures. */
export function fontRequest(model: string, png: Buffer) {
	return {
		model,
		messages: [
			{
				role: "user",
				content: [
					{ type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } },
					{ type: "text", text: FONT_PROMPT },
				],
			},
		],
		temperature: 0,
		max_tokens: 100,
		chat_template_kwargs: { enable_thinking: false },
		response_format: { type: "json_schema", json_schema: { name: "font", schema: z.toJSONSchema(TITLE_FONT) } },
	};
}

/** The font in the server's reply. Throws when there is none. */
export function readFont(reply: unknown): TitleFont {
	const content = (reply as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0]?.message?.content;
	if (typeof content !== "string") throw new Error("no answer in the reply");
	return TITLE_FONT.parse(JSON.parse(content));
}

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
