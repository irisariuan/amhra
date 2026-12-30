import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, mkdirSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import express from "express";
import { facesOf, readFaces, readList, readTags, searchList, unpack } from "../lib/addedFontPlan";
import { addFont, addedFont, fontFile, FontRefused, fontSample, removeFont, searchFonts, useAddedFonts } from "../lib/addedFonts";
import { fontRequest, readFamily } from "../lib/logoFontPlan";
import { colourByHand, dropFont, fontByHand, readFont, setColour, setFont, useLookFile } from "../lib/looks";

/** Fonts that an admin adds on the dashboard, and fonts and colours set by hand. */

/** A .tgz as npm has them. */
function pack(files: Record<string, string>) {
	const blocks = Object.entries(files).flatMap(([name, content]) => {
		const head = Buffer.alloc(512);
		head.write(`package/${name}`, 0, "latin1");
		head.write(content.length.toString(8).padStart(11, "0"), 124, "latin1");
		head.write("0", 156, "latin1");
		return [head, Buffer.from(content.padEnd(Math.ceil(content.length / 512) * 512, "\0"), "latin1")];
	});
	return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

const face = (file: string, weight: string, style = "normal", range = "U+0-FF, U+131") =>
	`@font-face {\n  font-family: 'Rye';\n  font-style: ${style};\n  font-display: swap;\n  font-weight: ${weight};\n  src: url(./files/${file}) format(woff2);\n  unicode-range: ${range};\n}\n`;
const listed = (id: string, family: string, more = {}) => ({ id, family, subsets: ["latin"], weights: [400], styles: ["normal"], variable: false, category: "display", type: "google", ...more });

describe("reading", () => {
	const tags = readTags("Rye,,/Theme/Woodtype,90\nRye,,/Expressive/Vintage,95\nRye,,/Quality/Drawing,100\nRye,,/Expressive/Calm,5\n\"Fraunces\",\"wght@100,opsz@9\",/Serif/Old Style,80");

	test("a font is described by its strongest tags", () => {
		expect(tags.get("Rye")).toEqual(["vintage", "woodtype"]);
		expect(tags.get("Fraunces")).toEqual(["old style"]);
	});

	test("the list is searched by name and by look, and has no icons", () => {
		const list = readList([listed("rye", "Rye"), listed("rye-bread", "Rye Bread"), listed("x", "A Rye"), listed("icons", "Rye Icons", { category: "icons" }), listed("../up", "Rye Up"), null], tags);
		expect(searchList(list, "rye", 9).map(({ name }) => name)).toEqual(["Rye", "Rye Bread", "A Rye"]);
		expect(searchList(list, "woodtype", 9).map(({ look }) => look)).toEqual(["vintage, woodtype display letters"]);
		expect(searchList(list, " ", 9)).toEqual([]);
		expect(() => readList({})).toThrow();
	});

	test("only what looks like a font goes into our own style sheet", () => {
		expect(readFaces(face("a-1.woff2", "400") + face("../../x.woff2", "400") + face("b.woff2", "400", "normal", "U+0; } body { color: red") + face("c.woff2", "bold"))).toEqual([
			{ file: "a-1.woff2", weight: "400", italic: false, range: "U+0-FF, U+131" },
			{ file: "b.woff2", weight: "400", italic: false, range: "U+0" },
		]);
	});

	test("a package that is cut off or too large is refused", () => {
		expect(() => unpack(Buffer.from("no"), 1e6)).toThrow();
		expect(() => unpack(pack({ a: "x".repeat(5000) }), 1000)).toThrow();
	});

	test("of a font that is too large only the regular and bold are kept", () => {
		const file = (weight: number) => `rye-${weight}.woff2`;
		const files = unpack(pack(Object.fromEntries([400, 500, 700].flatMap((weight) => [[`${weight}.css`, face(file(weight), String(weight))], [`files/${file(weight)}`, "x".repeat(100)]]))), 1e6);
		expect(facesOf(files, 1000).map(({ weight }) => weight)).toEqual(["400", "500", "700"]);
		expect(facesOf(files, 250).map(({ weight }) => weight)).toEqual(["400", "700"]);
		expect(() => facesOf(files, 100)).toThrow("too large");
		expect(() => facesOf(new Map(), 100)).toThrow("no font");
	});
});

const dir = mkdtempSync(join(tmpdir(), "addedFonts-"));
const realFetch = globalThis.fetch;
const tgz = pack({ "400.css": face("rye-latin-400-normal.woff2", "400"), "files/rye-latin-400-normal.woff2": "wOF2 rye" });
let asked: string[] = [];
let integrity = "";
let there = true;

let count = 0;
beforeEach(() => {
	const own = join(dir, String(count++));
	mkdirSync(own);
	useAddedFonts(own);
	useLookFile(join(own, "looks.json"));
	asked = [];
	there = true;
	integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
		asked.push(url);
		if (!there) throw new Error("no way there");
		if (url === "https://api.fontsource.org/v1/fonts") return Response.json([listed("rye", "Rye", { variable: true }), listed("own", "Own", { type: "other" })]);
		if (url.endsWith("families.csv")) return new Response("Rye,,/Theme/Woodtype,90");
		if (url === "https://registry.npmjs.org/@fontsource/rye/latest" || url === "https://registry.npmjs.org/@fontsource/rye/6.0.1") return Response.json({ version: "6.0.1", dist: { tarball: "https://registry.npmjs.org/rye.tgz", integrity } });
		if (url === "https://registry.npmjs.org/rye.tgz") return new Response(tgz);
		if (url.startsWith("https://fonts.googleapis.com/")) return new Response("src: url(https://fonts.gstatic.com/l/font?kit=1) format('truetype')");
		if (url.startsWith("https://fonts.gstatic.com/")) return new Response("sample");
		return new Response("", { status: 404 });
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const refusal = (error: unknown) => (error as FontRefused).reason;

describe("adding a font", () => {
	test("its files are fetched once and served from here", async () => {
		expect(await addFont("rye", "ariuan")).toMatchObject({ name: "Rye", version: "6.0.1", from: "@fontsource/rye", weights: [400], variable: false, italic: false, look: "woodtype display letters" });
		const before = asked.length;
		const css = String(await fontFile("rye", "font.css"));
		expect(css).toContain('font-family:"amhra-rye"');
		expect(css).toContain("url(rye-latin-400-normal.woff2)");
		expect(css).not.toContain("http");
		expect(String(await fontFile("rye", "rye-latin-400-normal.woff2"))).toBe("wOF2 rye");
		expect(await fontFile("rye", "../addedFonts.json")).toBeNull();
		expect(await fontFile("..", "font.css")).toBeNull();
		expect(asked).toHaveLength(before);
		expect(await addFont("rye", "ariuan").catch(refusal)).toBe("there");
	});

	test("files that were lost are fetched again, in the same version", async () => {
		await addFont("rye", "ariuan");
		rmSync(join(dir, String(count - 1), "fonts"), { recursive: true });
		expect(String(await fontFile("rye", "rye-latin-400-normal.woff2"))).toBe("wOF2 rye");
		expect(asked).toContain("https://registry.npmjs.org/@fontsource/rye/6.0.1");
	});

	test("what npm says is something else is not used", async () => {
		integrity = "sha512-other";
		expect(await addFont("rye", "ariuan").catch(refusal)).toBe("unreachable");
		expect(addedFont("rye")).toBeNull();
		expect(existsSync(join(dir, String(count - 1), "fonts"))).toBe(false);
	});

	test("one that is not in the list, or cannot be reached, says so", async () => {
		expect(await addFont("nothing", "ariuan").catch(refusal)).toBe("unknown");
		expect(await addFont("own", "ariuan").catch(refusal)).toBe("unknown");
		useAddedFonts(dir);
		there = false;
		expect(await searchFonts("rye").catch(refusal)).toBe("unreachable");
	});

	test("a sample is only a font's own name, and only from Google's", async () => {
		expect(String(await fontSample("rye"))).toBe("sample");
		expect(asked.find((url) => url.includes("googleapis"))).toBe("https://fonts.googleapis.com/css2?family=Rye&text=Rye");
		expect(await fontSample("own")).toBeNull();
	});

	test("a name that every object has is no font", async () => {
		expect(addedFont("constructor")).toBeNull();
		expect(await fontFile("constructor", "font.css")).toBeNull();
	});

	test("removed, its files go", async () => {
		await addFont("rye", "ariuan");
		expect(removeFont("rye")).toBe(true);
		expect(readdirSync(join(dir, String(count - 1), "fonts"))).toEqual([]);
		expect(removeFont("rye")).toBe(false);
	});
});

test("the model is told of added fonts, and the longest name in its answer counts", () => {
	const more = [{ id: "roboto", name: "Roboto", look: "plain letters" }, { id: "metal-mania-two", name: "Metal Mania Two", look: "spikes" }];
	const { text } = fontRequest("m", Buffer.from(""), "X", [], more).messages[0]!.content[1]! as { text: string };
	expect(text).toContain("Roboto: plain letters.");
	expect(text.indexOf("Helvetica")).toBeGreaterThan(text.indexOf("Metal Mania Two"));
	const reply = (content: string) => ({ choices: [{ message: { content } }] });
	expect(readFamily(reply("Metal Mania Two"), more)).toBe("added:metal-mania-two");
	expect(readFamily(reply("Roboto Slab"), more)).toBe("slab");
	expect(readFamily(reply("Roboto"), more)).toBe("added:roboto");
});

describe("set by hand", () => {
	const who = { of: "X", by: "ariuan" };
	const font = { family: "added:rye", weight: 400, slant: 0, spacing: 0 } as const;

	test("a font that is removed goes from the artists that had it", async () => {
		expect(readFont(font)).toBeUndefined();
		await addFont("rye", "ariuan");
		expect(readFont(font)).toEqual(font);
		setFont("a", font, who);
		setFont("b", { ...font, family: "serif" }, who);
		expect(fontByHand("a")).toEqual(font);
		dropFont("rye");
		expect(fontByHand("a")).toBeNull();
		expect(fontByHand("b")?.family).toBe("serif");
	});

	test("both can be taken back", () => {
		setColour("m", "#ff0000", who);
		expect(colourByHand("m")).toBe("#ff0000");
		setColour("m", null, who);
		expect(colourByHand("m")).toBeNull();
	});

	test("what is no font is refused", () => {
		expect(readFont({ ...font, family: "serif", weight: 5000 })).toBeUndefined();
		expect(readFont({ ...font, family: "url(x)" })).toBeUndefined();
		expect(readFont({ ...font, family: "constructor" })).toBeUndefined();
		expect(readFont({ ...font, family: "added:constructor" })).toBeUndefined();
		expect(readFont(null)).toBeUndefined();
	});
});

describe("the routes", async () => {
	const hadUrl = process.env.DATABASE_URL;
	process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
	const auth = await import("../lib/server/auth");
	const { Permission } = await import("../lib/db/permission");
	const { registerLookRoutes } = await import("../lib/server/lookRoutes");
	if (hadUrl === undefined) delete process.env.DATABASE_URL;
	else process.env.DATABASE_URL = hadUrl;

	/** What the one who asks may do. */
	let holds = 0;
	const spies = [
		spyOn(auth, "auth").mockImplementation(((needed: number) => (_req: unknown, res: { sendStatus: (n: number) => void }, next: () => void) => ((holds & needed) === needed ? next() : res.sendStatus(403))) as never),
		spyOn(auth, "getRequestAccount").mockImplementation(() => ({ id: "me-me-me-me", displayName: null }) as never),
	];
	const app = express();
	registerLookRoutes(app);
	const server: Server = app.listen(0, "127.0.0.1");
	await new Promise<void>((resolve) => (server.listening ? resolve() : server.once("listening", resolve)));
	const send = (path: string, method = "GET", body?: object) =>
		fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api${path}`, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
	afterAll(() => {
		for (const spy of spies) spy.mockRestore();
		server.close();
	});
	const ID = "11111111-2222-3333-4444-555555555555";
	const serif = { family: "serif", weight: 400, slant: 0, spacing: 0 };

	test("only who may change the bot's settings can change anything, but everyone gets the fonts", async () => {
		await addFont("rye", "ariuan");
		holds = Permission.User;
		for (const [path, method] of [["/admin/looks", "GET"], ["/admin/looks/artists?q=x", "GET"], [`/admin/looks/artist/${ID}`, "GET"], [`/admin/looks/artist/${ID}`, "POST"], [`/admin/looks/album/${ID}`, "POST"], ["/admin/looks/again", "POST"], ["/admin/fonts/search?q=rye", "GET"], ["/admin/fonts", "POST"], ["/admin/fonts/rye", "DELETE"]] as const)
			expect([path, (await send(path, method, method === "POST" ? {} : undefined)).status]).toEqual([path, 403]);
		const css = await send("/fonts/rye/6.0.1/font.css");
		expect([css.status, css.headers.get("content-type")]).toEqual([200, "text/css; charset=utf-8"]);
		expect((await send("/fonts/rye/6.0.1/rye-latin-400-normal.woff2")).headers.get("content-type")).toBe("font/woff2");
	});

	test("a font and a colour are set and taken back", async () => {
		holds = Permission.User | Permission.GlobalSettings;
		expect((await send(`/admin/looks/artist/${ID}`, "POST", { font: serif, of: "X" })).status).toBe(200);
		expect(fontByHand(ID)).toEqual(serif as never);
		expect((await send(`/admin/looks/artist/${ID}`, "POST", { font: null })).status).toBe(200);
		expect(fontByHand(ID)).toBeNull();
		expect((await send(`/admin/looks/album/${ID}`, "POST", { colour: "#AA0011" })).status).toBe(200);
		expect(colourByHand(ID)).toBe("#aa0011");
		expect((await send(`/admin/looks/album/${ID}`, "POST", { colour: "red" })).status).toBe(400);
		expect((await send("/admin/looks/artist/x", "POST", { font: serif })).status).toBe(400);
		expect((await send(`/admin/looks/artist/${ID}`, "POST", {})).status).toBe(400);
	});

	test("choosing again takes back what was set by hand for that artist", async () => {
		holds = Permission.User | Permission.GlobalSettings;
		setFont(ID, serif as never, { of: "X", by: "ariuan" });
		expect((await send("/admin/looks/again", "POST", {})).status).toBe(200);
		expect(fontByHand(ID)).not.toBeNull();
		expect((await send("/admin/looks/again", "POST", { artistId: ID })).status).toBe(200);
		expect(fontByHand(ID)).toBeNull();
	});

	test("a font is found, added, described and removed", async () => {
		holds = Permission.User | Permission.GlobalSettings;
		expect(await (await send("/admin/fonts/search?q=rye")).json()).toMatchObject([{ id: "rye", added: false, google: true }]);
		expect((await send("/admin/fonts", "POST", { id: "rye" })).status).toBe(200);
		expect((await send("/admin/fonts", "POST", { id: "rye" })).status).toBe(409);
		expect((await send("/admin/fonts/rye", "POST", { look: "of the Wild West" })).status).toBe(200);
		const { fonts } = (await (await send("/admin/looks")).json()) as { fonts: object[] };
		expect(fonts).toMatchObject([{ id: "rye", look: "of the Wild West", uses: 0 }]);
		expect((await send("/admin/fonts/rye", "DELETE")).status).toBe(200);
		expect((await send("/admin/fonts/rye", "DELETE")).status).toBe(404);
	});
});
