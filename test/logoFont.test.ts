import { afterEach, beforeEach, expect, test } from "bun:test";
import { deflateSync, inflateSync } from "node:zlib";
import { readLogoFont, resetLogoFont, stopReadingLogo } from "../lib/logoFont";
import { fontRequest, onBackground, readFont } from "../lib/logoFontPlan";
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

test("only an answer within the font's limits counts", () => {
	const reply = (content: string) => ({ choices: [{ message: { content } }] });
	expect(readFont(reply('{"weight": 900, "slant": 0, "spacing": 0.1}'))).toEqual({ weight: 900, slant: 0, spacing: 0.1 });
	expect(() => readFont(reply('{"weight": 950, "slant": 0, "spacing": 0}'))).toThrow();
	expect(() => readFont(reply("bold"))).toThrow();
	expect(() => readFont({})).toThrow();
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
	answer(() => Response.json({ choices: [{ message: { content: '{"weight":300,"slant":8,"spacing":0.02}' } }] }));
	expect(await readLogoFont(logo, setting)).toEqual({ weight: 300, slant: 8, spacing: 0.02 });
	expect(asked.map(({ url }) => url)).toEqual(["https://is1-ssl.mzstatic.com/image/thumb/V7/448x448bb.png", "http://127.0.0.1:8085/v1/chat/completions"]);
	const sent = JSON.parse(String(asked[1]!.init?.body)) as ReturnType<typeof fontRequest>;
	expect(sent.messages[0]!.content[0]!.image_url?.url).toStartWith("data:image/png;base64,iVBOR");
	expect(sent.response_format.json_schema.schema).toMatchObject({ required: ["weight", "slant", "spacing"] });
});

test("after a failure it is left alone for a while", async () => {
	answer(() => new Response("", { status: 500 }));
	expect(await readLogoFont(logo, setting)).toBeNull();
	expect(await readLogoFont(logo, setting)).toBeNull();
	expect(asked).toHaveLength(2);
});

test("someone's command stops it", async () => {
	answer((init) => new Promise((_, reject) => {
		init?.signal?.addEventListener("abort", () => reject(new Error("stopped")));
		stopReadingLogo();
	}));
	expect(await readLogoFont(logo, setting)).toBeNull();
});
