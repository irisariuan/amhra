import { afterEach, beforeEach, expect, test } from "bun:test";
import { deflateSync, inflateSync } from "node:zlib";
import { readLogoFont, resetLogoFont, stopReadingLogo } from "../lib/logoFont";
import { fontLike, fontRequest, measure, onBackground, readFamily, titleFont } from "../lib/logoFontPlan";
import type { Setting } from "../lib/setting";
import { pictureEndpoint } from "../lib/voice/intentServer";

/** A PNG with see-through colour, as Apple's logos are; the checksums are not looked at. */
function png(width: number, rows: number[][], colourType = 6) {
	const chunk = (type: string, data: Buffer) => {
		const length = Buffer.alloc(4);
		length.writeUInt32BE(data.length);
		return Buffer.concat([length, Buffer.from(type), data, Buffer.alloc(4)]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(rows.length, 4);
	header.set([8, colourType, 0, 0, 0], 8);
	return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.from(rows.flat()))), chunk("IEND", Buffer.alloc(0))]);
}

/** The colour at a place of what onBackground made, which has no filters. */
function colourAt(picture: Buffer, x: number, y: number) {
	const width = picture.readUInt32BE(16);
	const at = picture.indexOf("IDAT");
	const data = inflateSync(picture.subarray(at + 4, at + 4 + picture.readUInt32BE(at - 4)));
	const from = y * (width * 3 + 1) + 1 + x * 3;
	return [...data.subarray(from, from + 3)];
}

const WHITE = [255, 255, 255, 255];
const NOTHING = [0, 0, 0, 0];

test("a white logo gets a dark background, a dark one a white background", () => {
	const white = onBackground(png(2, [[0, ...WHITE, ...NOTHING]]));
	expect(white.readUInt32BE(16)).toBe(62);
	expect([colourAt(white, 30, 30), colourAt(white, 31, 30), colourAt(white, 0, 0)]).toEqual([[255, 255, 255], [20, 20, 20], [20, 20, 20]]);
	const dark = onBackground(png(2, [[0, 0, 0, 0, 255, ...NOTHING]]));
	expect([colourAt(dark, 30, 30), colourAt(dark, 31, 30)]).toEqual([[0, 0, 0], [255, 255, 255]]);
});

test("every way a PNG packs its rows is read", () => {
	// Two rows of two pixels, (200 100 50) and one a little lighter, told as differences
	const plain = [200, 100, 50, 255, 210, 110, 60, 255];
	const expected = [[200, 100, 50], [210, 110, 60]];
	const second: Record<number, number[]> = {
		0: plain,
		1: [200, 100, 50, 255, 10, 10, 10, 0],
		2: [0, 0, 0, 0, 0, 0, 0, 0],
		3: [100, 50, 25, 128, 5, 5, 5, 0],
		4: [0, 0, 0, 0, 0, 0, 0, 0],
	};
	for (const [filter, row] of Object.entries(second)) {
		const picture = onBackground(png(2, [[0, ...plain], [Number(filter), ...row]]));
		expect([filter, colourAt(picture, 30, 31), colourAt(picture, 31, 31)]).toEqual([filter, ...expected]);
	}
});

test("what is no PNG, or one of another kind, is refused", () => {
	expect(() => onBackground(Buffer.from("GIF89a"))).toThrow();
	expect(() => onBackground(png(1, [[0, 0]], 3))).toThrow();
	expect(() => onBackground(png(9_999, [[0, ...WHITE]]))).toThrow();
});

/** Stems of letters, `thick` and `apart` px, that lean one px to the right every `every` rows. */
const stems = (thick: number, apart: number, every = Infinity) => {
	const [tall, count] = [60, 6];
	const width = count * (thick + apart) + tall;
	return png(width, Array.from({ length: tall }, (_, y) => [0, ...
		Array.from({ length: width }, (_, x) => {
			const at = x - Math.floor((tall - 1 - y) / every);
			return at >= 0 && at < count * (thick + apart) && at % (thick + apart) < thick ? WHITE : NOTHING;
		}).flat()],
	));
};
test("how thick, slanted and far apart the letters are is measured", () => {
	expect(fontLike(measure(stems(20, 6))!)).toEqual({ weight: 900, slant: 0, spacing: 0 });
	const thin = fontLike(measure(stems(4, 60))!);
	expect(thin.weight).toBeLessThan(300);
	expect(thin.spacing).toBe(0.3);
	// One in six is 9.5 degrees
	const { slant } = fontLike(measure(stems(12, 20, 6))!);
	expect(Math.abs(slant - 9.5)).toBeLessThan(2);
	expect(measure(stems(0, 5))).toBeNull();
});

test("the kind of font is found in the model's answer", () => {
	const reply = (content: string) => ({ choices: [{ message: { content } }] });
	expect(readFamily(reply("Fraunces"))).toBe("serif");
	expect(readFamily(reply("**Great Vibes**."))).toBe("calligraphy");
	expect(readFamily(reply("Caveat"))).toBe("handwriting");
	expect(() => readFamily(reply("Comic Sans"))).toThrow();
	expect(() => readFamily({})).toThrow();
});

test("letters with thin cross strokes are not set in plain ones", () => {
	const letters = { stroke: 0.11, lean: 0, gap: 0.1, contrast: 2 };
	expect(titleFont("plain", letters).family).toBe("serif");
	expect(titleFont("wide", letters).family).toBe("serif");
	expect(titleFont("calligraphy", letters).family).toBe("serif");
	expect(titleFont("calligraphy", { ...letters, lean: 20 }).family).toBe("calligraphy");
	expect(titleFont("handwriting", letters).family).toBe("handwriting");
	expect(titleFont("plain", { ...letters, contrast: 1.2 }).family).toBe("plain");
	expect(titleFont("plain", { ...letters, stroke: 0.3 }).family).toBe("plain");
	// Bodoni Moda only for letters like its own
	expect(titleFont("fashion", { ...letters, contrast: 6 }).family).toBe("fashion");
	expect(titleFont("marker", { ...letters, contrast: 6 }).family).toBe("fashion");
	expect(titleFont("added:rye", { ...letters, contrast: 6 }).family).toBe("added:rye");
	expect(titleFont("fashion", letters).family).toBe("serif");
	expect(titleFont("deco", letters).family).toBe("serif");
	expect(titleFont("deco", { ...letters, stroke: 0.3 }).family).toBe("deco");
	expect(titleFont("deco", { ...letters, contrast: 1.1 }).family).toBe("plain");
	expect(titleFont("deco", { ...letters, lean: 10 }).family).toBe("plain");
	expect(titleFont("fashion", { ...letters, stroke: 0.37, lean: 10 }).family).toBe("plain");
});

const at = (setting: Partial<Setting>) => pictureEndpoint(setting as Setting, "darwin", "arm64");
test("only a Gemma 4 that is served with its eyes is shown a logo", () => {
	expect(at({})).toBeNull();
	expect(at({ VOICE_INTENT_MODEL_URL: "http://127.0.0.1:8085/v1" })).toBeNull();
	expect(at({ VOICE_RECOGNISER: "gemma-4-E2B" })?.model).toBe("ggml-org/gemma-4-E2B-it-GGUF:Q4_0");
	const own = { VOICE_INTENT_MODEL_URL: "http://127.0.0.1:8085/v1", VOICE_INTENT_MODEL: "gemma-4-12b" };
	// The bot would start MLX's server, which takes text only
	expect(at(own)).toBeNull();
	expect(at({ ...own, VOICE_INTENT_MODEL_SERVE: false })?.model).toBe("gemma-4-12b");
});

const realFetch = globalThis.fetch;
const artist = { name: "Coldplay", genres: ["pop rock"] };
const setting = { VOICE_RECOGNISER: "gemma-4-E2B" } as Setting;
const logo = { path: "/image/thumb/V7", width: 10, height: 5 };
let asked: { url: string; init?: RequestInit }[] = [];
const answer = (model: (init?: RequestInit) => Response | Promise<Response>) => {
	globalThis.fetch = (async (url: string, init?: RequestInit) => {
		asked.push({ url, init });
		return url.startsWith("https://is1-ssl.mzstatic.com/") ? new Response(png(1, [[0, ...WHITE]])) : model(init);
	}) as unknown as typeof fetch;
};
beforeEach(() => {
	asked = [];
	resetLogoFont();
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

test("the model is shown the logo and its font is taken", async () => {
	answer(() => Response.json({ choices: [{ message: { content: "Fraunces" } }] }));
	expect(await readLogoFont(logo, artist, setting)).toEqual({ family: "serif", weight: 900, slant: 0, spacing: 0 });
	expect(asked.map(({ url }) => url)).toEqual(["https://is1-ssl.mzstatic.com/image/thumb/V7/448x448bb.png", "http://127.0.0.1:8085/v1/chat/completions"]);
	const sent = JSON.parse(String(asked[1]!.init?.body)) as ReturnType<typeof fontRequest>;
	expect(sent.messages[0]!.content[0]!.image_url?.url).toStartWith("data:image/png;base64,iVBOR");
	expect(sent.messages[0]!.content[1]!.text).toContain("Coldplay (pop rock)");
});

test("after a failure it is left alone for a while", async () => {
	answer(() => new Response("", { status: 500 }));
	expect(await readLogoFont(logo, artist, setting)).toBeUndefined();
	expect(await readLogoFont(logo, artist, setting)).toBeUndefined();
	expect(asked).toHaveLength(2);
});

test("a logo without an answer holds up no other", async () => {
	answer(() => Response.json({ choices: [{ message: { content: "  " } }] }));
	expect(await readLogoFont(logo, artist, setting)).toBeNull();
	globalThis.fetch = (async () => new Response("no PNG")) as unknown as typeof fetch;
	expect(await readLogoFont(logo, artist, setting)).toBeNull();
	globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
	expect(await readLogoFont(logo, artist, setting)).toBeNull();
	answer(() => Response.json({ choices: [{ message: { content: "Fraunces" } }] }));
	expect((await readLogoFont(logo, artist, setting))?.family).toBe("serif");
});

test("none is begun while someone speaks", async () => {
	answer(() => Response.json({ choices: [{ message: { content: "Fraunces" } }] }));
	stopReadingLogo();
	expect(await readLogoFont(logo, artist, setting)).toBeUndefined();
	expect(asked).toHaveLength(0);
});

test("someone's command stops it", async () => {
	answer((init) => new Promise((_, reject) => {
		init?.signal?.addEventListener("abort", () => reject(new Error("stopped")));
		stopReadingLogo();
	}));
	expect(await readLogoFont(logo, artist, setting)).toBeUndefined();
});
