import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findAlbum } from "../lib/movingCover";
import { artistOf, coversOf, pickAlbums, readAlbum, readAlbums, readLogo, releasesOf } from "../lib/movingCoverPlan";
import { resetLogoFont } from "../lib/logoFont";
import { setColour, setFont, useLookFile } from "../lib/looks";
import { artistToEdit, chooseAgain, findArtists, learnFont, learnPlaying, shownSongInfo, useSongInfoFile } from "../lib/songInfo";
import type { Setting } from "../lib/setting";
import type { SongInfo } from "../lib/songInfoPlan";
import { songLevels } from "../lib/voice/songLevels";

/** Apple Music is stubbed, in the shape its pages have. */

const page = (sections: object[]) =>
	`<html><script type="application/json" id="serialized-server-data">${JSON.stringify({ data: [{ data: { sections } }] })}</script></html>`;
const album = (id: string, name: string, ...artists: string[]) => ({
	contentDescriptor: { kind: "album", identifiers: { storeAdamID: id } },
	titleLinks: [{ title: name }],
	subtitleLinks: artists.map((title) => ({ title })),
});
const path = (name: string) => `/itunes-assets/HLSMusic126/v4/0e/66/6b/0e666b3f-39d8/${name}_default.m3u8`;
const albumPage = (host = "mvod.itunes.apple.com") =>
	page([{ items: [{
		videoArtwork: { dictionary: { motionDetailSquare: { video: `https://${host}${path("P1")}` } } },
		tallVideoArtwork: { dictionary: { motionDetailTall: { video: `https://${host}${path("P2")}` } } },
	}] }]);
const info: SongInfo = {
	recording: "r", title: "Blinding Lights", artist: "The Weeknd", mainArtist: "The Weeknd", artistId: "a", artistNames: ["Abel Tesfaye"], album: "After Hours", albumId: "g",
};

describe("which album", () => {
	const names = (albums: ReturnType<typeof album>[], of = info) => pickAlbums(readAlbums(page([{ items: albums }])), of).map(({ id }) => id);

	test("the one of just that name first, then other editions, never a remix album or someone else's", () => {
		expect(names([
			album("1", "After Hours (Deluxe)", "The Weeknd"),
			album("2", "After Hours", "The Weeknd"),
			album("3", "After Hours (Remixes) - EP", "The Weeknd"),
			album("4", "After Hours - Single", "charlieonnafriday"),
			album("5", "After Hours Live", "The Weeknd"),
		])).toEqual(["2", "1"]);
	});

	test("the same album under a longer name", () => {
		const of = (name: string, found: string) => names([album("1", found, "The Weeknd")], { ...info, album: name });
		expect(of("New Jeans", "NewJeans 1st EP 'New Jeans'")).toEqual(["1"]);
		expect(of("Armageddon", "Armageddon - The 1st Album")).toEqual(["1"]);
		expect(of("KPop Demon Hunters", "KPop Demon Hunters (Soundtrack from the Netflix Film)")).toEqual(["1"]);
		expect(of("New Jeans", "Live at 'New Jeans'")).toEqual([]);
		expect(of("Confessions", "Confessions - The Remix Album")).toEqual([]);
		expect(of("÷", "÷ (Deluxe)")).toEqual(["1"]);
		expect(of("÷", "= (Deluxe)")).toEqual([]);
	});

	test("a song's title of only signs is like no other", () => {
		const song = { title: "???", artists: ["The Weeknd"], album: "1" };
		expect(releasesOf([song], { ...info, title: "÷" })).toEqual([]);
		expect(releasesOf([song], { ...info, title: "???" })).toEqual(["1"]);
		expect(releasesOf([{ ...song, title: "Blinding Lights (feat. X)" }], info)).toEqual(["1"]);
	});

	test("an artist's name has to be all of it", () => {
		const iu = { ...info, artist: "IU", mainArtist: "IU", artistNames: [], album: "Palette" };
		expect(names([album("1", "Palette", "Genius"), album("2", "Palette", "eill", "IU")], iu)).toEqual(["2"]);
	});
});

test("only videos from Apple's own address are taken", () => {
	expect(readAlbum(albumPage()).moving).toEqual({ square: path("P1"), tall: path("P2") });
	expect(readAlbum(albumPage("evil.example")).moving).toBeNull();
	expect(readAlbum(page([{ items: [{}] }]))).toMatchObject({ moving: null, still: null });
	expect(() => readAlbum("<html></html>")).toThrow();
	const picture = (host: string) => readAlbum(page([{ items: [{ artwork: { dictionary: { url: `https://${host}/image/thumb/Music/v4/ab/a.rgb.jpg/{w}x{h}bb.{f}` } } }] }])).still;
	expect(picture("is1-ssl.mzstatic.com")).toBe("/image/thumb/Music/v4/ab/a.rgb.jpg");
	expect(picture("evil.example")).toBeNull();
});

test("covers that look the same are given once, the standard edition's first", () => {
	/** With colours as Apple gives them for editions of real albums */
	const edition = (name: string, video: string | null, bgColor: string, textColor1: string) =>
		readAlbum(page([{ items: [{
			artwork: { dictionary: { url: `https://is1-ssl.mzstatic.com/image/thumb/${name}.jpg/{w}x{h}bb.{f}`, bgColor, textColor1 } },
			videoArtwork: video && { dictionary: { motionDetailSquare: { video: `https://mvod.itunes.apple.com${path(video)}`, previewFrame: { bgColor, textColor1 } } } },
		}] }]));
	const covers = coversOf([
		edition("standard", "A", "25170c", "ffffff"),
		edition("clean", "B", "1a120c", "ffffff"),
		edition("deluxe", "C", "69b2c4", "0d0705"),
		edition("live", null, "20170e", "e6c08e"),
		edition("again", "C", "ffffff", "000000"),
	]);
	expect(covers.moving).toEqual([{ square: path("A") }, { square: path("C") }]);
	expect(covers.still).toEqual(["standard", "deluxe", "live", "again"].map((name) => `/image/thumb/${name}.jpg`));
	// Without colours only the same picture is the same
	const plain = (name: string) => ({ moving: { square: name }, movingColours: [], still: name, stillColours: [] });
	expect(coversOf([plain("a"), plain("b"), plain("a")]).still).toEqual(["a", "b"]);
});

/** Who an album is by, as its page links to them */
const by = (...artists: [string, string][]) => ({
	subtitleLinks: artists.map(([id, title]) => ({ title, segue: { destination: { contentDescriptor: { kind: "artist", identifiers: { storeAdamID: id } } } } })),
});
const logoPage = (url = "https://is1-ssl.mzstatic.com/image/thumb/V7EGiP85yrX/{w}x{h}{c}.{f}", width = 6090) =>
	page([{ items: [{ artistLogo: { dictionary: { url, width, height: 2100 } } }] }]);

test("the artist is the album's, not another of the same name", () => {
	const from = (song: SongInfo, ...artists: [string, string][]) => artistOf([readAlbum(page([{ items: [by(...artists)] }]))], song);
	const of = (...artists: [string, string][]) => from(info, ...artists);
	expect(of(["9", "Daft Punk"], ["7", "the weeknd"])).toBe("7");
	expect(of(["8", "Abel Tesfaye"])).toBe("8");
	expect(of(["9", "Daft Punk"])).toBeNull();
	expect(of(["../1", "The Weeknd"])).toBeNull();
	const both = { ...info, artist: "The Weeknd & Daft Punk", artistNames: ["Daft Punk", "Abel Tesfaye"] };
	expect(from(both, ["9", "Daft Punk"], ["7", "The Weeknd"])).toBe("7");
	expect(from(both, ["9", "Daft Punk"])).toBeNull();
});

test("a logo is a picture from Apple's own address, with its size", () => {
	expect(readLogo(logoPage())).toEqual({ path: "/image/thumb/V7EGiP85yrX", width: 6090, height: 2100 });
	expect(readLogo(logoPage("https://evil.example/image/thumb/V7EGiP85yrX/{w}x{h}{c}.{f}"))).toBeNull();
	expect(readLogo(logoPage("https://is1-ssl.mzstatic.com/image/thumb/../a/{w}x{h}{c}.{f}"))).toBeNull();
	expect(readLogo(logoPage(undefined, 0))).toBeNull();
	expect(readLogo(page([{ items: [{ artistLogo: null }] }]))).toBeNull();
	expect(() => readLogo(page([]))).toThrow();
});

describe("asking Apple", () => {
	const realFetch = globalThis.fetch;
	const dir = mkdtempSync(join(tmpdir(), "moving-cover-"));
	let asked: string[] = [];
	const answer = (reply: (url: URL) => Response) => {
		globalThis.fetch = (async (url: string) => {
			asked.push(url);
			return reply(new URL(url));
		}) as unknown as typeof fetch;
	};
	/** Starts from a song MusicBrainz has told all about, so that only Apple is asked. */
	const knowing = (name: string, song = info, more: Record<string, object> = {}) => {
		const file = join(dir, name);
		const kept = (value: unknown) => ({ at: Date.now(), value });
		writeFileSync(file, JSON.stringify({ reader: 4, songs: { [video.id]: kept(song) }, genres: { a: kept([]) }, covers: { g: kept(true) }, ...more }));
		useSongInfoFile(file);
	};
	const video = { id: "4NRXx6U8ABQ", title: "The Weeknd - Blinding Lights", channel: "The Weeknd", durationInSec: 200 };
	const url = `https://www.youtube.com/watch?v=${video.id}`;

	beforeEach(() => {
		process.env.MUSICBRAINZ = process.env.MOVING_COVERS = "1";
		asked = [];
	});
	afterEach(() => {
		process.env.MUSICBRAINZ = process.env.MOVING_COVERS = "0";
		globalThis.fetch = realFetch;
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	test("the second store is searched when the first does not have the album", async () => {
		answer(({ pathname }) =>
			new Response(pathname === "/jp/search" ? page([{ items: [album("7", "After Hours", "The Weeknd")] }]) : pathname === "/jp/album/7" ? albumPage() : page([])),
		);
		expect(await findAlbum(info)).toEqual({ covers: { moving: [{ square: path("P1"), tall: path("P2") }], still: [] }, artist: null });
		expect(asked).toHaveLength(3);
		expect(new URL(asked[0]!).searchParams.get("term")).toBe("The Weeknd After Hours");
	});

	test("the playing song's is shown, and asked for once", async () => {
		knowing("a.json");
		answer(({ pathname }) =>
			new Response(pathname.endsWith("/search") ? page([{ items: [album("7", "After Hours", "The Weeknd")] }]) : albumPage()),
		);
		await learnPlaying(video);
		await learnPlaying(video);
		expect(shownSongInfo(url)?.movingCover).toEqual({ square: path("P1"), tall: path("P2") });
		expect(asked).toHaveLength(2);
		process.env.MOVING_COVERS = "0";
		expect(shownSongInfo(url)?.movingCover).toBeNull();
	});

	test("a song whose album has none gets its single's, and nobody else's", async () => {
		const song = (id: string, title: string, artist: string) => ({
			contentDescriptor: { kind: "song", url: `https://music.apple.com/us/album/a-song/${id}?i=1` },
			title,
			subtitleLinks: [{ title: artist }],
		});
		const release = (title: string, video: string | null, ...artists: [string, string][]) =>
			page([{ items: [{ title, ...by(...artists), videoArtwork: video && { dictionary: { motionDetailSquare: { video: `https://mvod.itunes.apple.com${path(video)}` } } } }] }]);
		const weeknd: [string, string] = ["55", "The Weeknd"];
		const pages: Record<string, string> = {
			"/us/album/7": release("After Hours", null, weeknd),
			"/us/album/10": release("Live at SoFi", "LIVE", weeknd),
			"/us/album/11": release("Blinding Lights", "HITS"),
			"/us/album/15": release("The Highlights", "OWN-HITS", weeknd),
			"/us/album/12": release("Blinding Lights - Single", "SINGLE", weeknd),
		};
		answer(({ pathname, searchParams }) =>
			new Response(
				pathname !== "/us/search" ? (pages[pathname] ?? page([{ items: [{}] }]))
				: searchParams.get("term") === "The Weeknd After Hours" ? page([{ items: [album("7", "After Hours", "The Weeknd")] }])
				: page([{ items: [
					song("10", "Blinding Lights", "The Weeknd"),
					song("11", "Blinding Lights", "The Weeknd"),
					song("15", "Blinding Lights", "The Weeknd"),
					song("12", "Blinding Lights (feat. Someone)", "The Weeknd"),
					song("13", "Blinding Lights (Remix)", "The Weeknd"),
					song("14", "Blinding Lights", "Someone Else"),
				] }]),
			),
		);
		knowing("single.json");
		await learnPlaying(video);
		expect(shownSongInfo(url)).toMatchObject({ movingCover: { square: path("SINGLE") }, otherMovingCovers: [] });
		expect(asked.filter((one) => /album\/1[34]/.test(one))).toEqual([]);
		const before = asked.length;
		await learnPlaying(video);
		expect(asked).toHaveLength(before);

		// Also a song that is on no album
		knowing("no-album.json", { ...info, album: undefined, albumId: undefined });
		await learnPlaying(video);
		expect(shownSongInfo(url)?.movingCover).toEqual({ square: path("SINGLE") });
	});

	test("the font is asked for once an artist, and only where it shows", async () => {
		resetLogoFont();
		const setting = { VOICE_RECOGNISER: "gemma-4-E2B" } as Setting;
		const kept = (value: unknown) => ({ at: Date.now(), value });
		const logos = { a: kept({ apple: null, logo: { path: "/image/thumb/V7", width: 10, height: 5 } }) };
		const editions = { g: kept({ moving: [{ square: "x" }], still: [] }) };
		const song = (id: string) => `https://www.youtube.com/watch?v=${id}`;
		const other = "aaaaaaaaaaa";
		const font = { family: "serif", weight: 900, slant: 0, spacing: 0 };
		const white = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==", "base64");
		answer(({ hostname }) =>
			hostname === "127.0.0.1" ? Response.json({ choices: [{ message: { content: "Fraunces" } }] }) : new Response(white),
		);

		knowing("still.json", info, { logos, editions: { g: kept(null) } });
		await learnFont(url, setting);
		expect(asked).toEqual([]);

		knowing("font.json", info, { logos, editions, songs: { [video.id]: kept(info), [other]: kept({ ...info, title: "Heartless" }) } });
		await learnFont(url, setting);
		await learnFont(song(other), setting);
		expect(asked).toHaveLength(2);
		expect(shownSongInfo(song(other))?.artistLogo?.font).toEqual(font);

		knowing("none.json", info, { logos, editions });
		answer(({ hostname }) => (hostname === "127.0.0.1" ? Response.json({}) : new Response(white)));
		const before = asked.length;
		await learnFont(url, setting);
		await learnFont(url, setting);
		expect(asked).toHaveLength(before + 2);
		expect(shownSongInfo(url)?.artistLogo?.font).toBeNull();
	});

	test("a font set by hand counts, also without a logo, until it is taken back or chosen again", async () => {
		resetLogoFont();
		useLookFile(join(dir, "looks.json"));
		const setting = { VOICE_RECOGNISER: "gemma-4-E2B" } as Setting;
		const who = { of: "The Weeknd", by: "ariuan" };
		const [own, chosen] = [{ family: "neon", weight: 400, slant: 0, spacing: 0 }, { family: "serif", weight: 400, slant: 0, spacing: 0 }] as const;
		const kept = (value: unknown) => ({ at: Date.now(), value });
		const logo = { path: "/image/thumb/V7", width: 10, height: 5 };
		knowing("hand.json", info, { logos: { a: kept({ apple: null, logo, font: chosen }) }, editions: { g: kept({ moving: [{ square: "x" }], still: [] }) } });
		expect(shownSongInfo(url)).toMatchObject({ titleFont: chosen, colour: null });
		setFont("a", own, who);
		setColour("g", "#aa0011", who);
		expect(shownSongInfo(url)).toMatchObject({ titleFont: own, artistLogo: { font: own }, colour: "#aa0011" });

		// The model is not asked for what nobody would see
		answer(() => new Response("", { status: 500 }));
		chooseAgain("all");
		await learnFont(url, setting);
		expect(asked).toEqual([]);
		setFont("a", null, who);
		expect(shownSongInfo(url)?.titleFont).toBeNull();
		await learnFont(url, setting);
		expect(asked.length).toBeGreaterThan(0);

		knowing("handNoLogo.json", info, {});
		setFont("a", own, who);
		expect(shownSongInfo(url)).toMatchObject({ titleFont: own, artistLogo: null });
		setFont("a", null, who);
	});

	test("for the editor, artists are found by any of their names and songs, those set by hand first", () => {
		useLookFile(join(dir, "editor.json"));
		const who = { of: "Gone", by: "ariuan" };
		const kept = (value: unknown) => ({ at: Date.now(), value });
		const other = { ...info, artistId: "b", mainArtist: "米津玄師", artist: "米津玄師", artistNames: ["Kenshi Yonezu"], albumId: "h", album: "STRAY SHEEP", title: "Lemon" };
		knowing("editor-songs.json", info, {
			songs: {
				one: kept(null),
				aaaaaaaaaaa: kept(info),
				bbbbbbbbbbb: kept({ ...info, title: "Save Your Tears" }),
				ccccccccccc: kept({ ...info, albumId: undefined, album: undefined, title: "Alone" }),
				ddddddddddd: kept({ ...other, artistId: "c", altered: true }),
				eeeeeeeeeee: kept(other),
			},
		});
		const ids = (text: string) => findArtists(text).map(({ id }) => id);
		expect(ids("")).toEqual(["b", "a"]);
		expect([ids("yonezu"), ids("stray lemon"), ids("save tears"), ids("nobody")]).toEqual([["b"], ["b"], ["a"], []]);
		setColour("g", "#aa0011", who);
		expect(findArtists("")).toMatchObject([{ id: "a", byHand: true }, { id: "b", byHand: false }]);

		// One song of each album, the last one looked up
		expect(artistToEdit("a")).toMatchObject({ name: "The Weeknd", fontByHand: null, albums: [{ id: null, song: { title: "Alone" } }, { id: "g", videoId: "bbbbbbbbbbb", song: { title: "Save Your Tears", colour: "#aa0011" } }] });
		expect(artistToEdit("c")).toBeNull();
		// Its songs are forgotten after a while, what was set is not
		setFont("z", { family: "neon", weight: 400, slant: 0, spacing: 0 }, who);
		expect(ids("gone")).toEqual(["z"]);
		expect(artistToEdit("z")).toMatchObject({ name: "Gone", fontByHand: { family: "neon" }, albums: [] });
	});

	const withArtist = page([{ items: [{ ...by(["55", "The Weeknd"]), artwork: null }] }]);
	const apple = (artist: () => Response) => ({ pathname }: URL) =>
		pathname.endsWith("/search") ? new Response(page([{ items: [album("7", "After Hours", "The Weeknd")] }])) : pathname === "/us/artist/55" ? artist() : new Response(withArtist);

	test("the artist's logo comes along, also for a song whose covers were known before", async () => {
		const shown = { path: "/image/thumb/V7EGiP85yrX", width: 6090, height: 2100, font: null };
		knowing("logo.json");
		answer(apple(() => new Response(logoPage())));
		await learnPlaying(video);
		await learnPlaying(video);
		expect(shownSongInfo(url)?.artistLogo).toEqual(shown);
		expect(asked.map((asked) => new URL(asked).pathname)).toEqual(["/us/search", "/us/album/7", "/us/artist/55", "/us/search", "/jp/search"]);

		knowing("known.json", info, { editions: { g: { at: Date.now(), value: { moving: [{ square: "x" }], still: [] } } } });
		asked = [];
		await learnPlaying(video);
		await learnPlaying(video);
		expect(shownSongInfo(url)?.artistLogo).toEqual(shown);
		expect(asked).toHaveLength(5);
	});

	test("an artist without one is not asked for again", async () => {
		knowing("none.json");
		answer(apple(() => new Response(page([{ items: [{ artistLogo: null }] }]))));
		await learnPlaying(video);
		await learnPlaying(video);
		expect(shownSongInfo(url)?.artistLogo).toBeNull();
		// The last two are for the song, as its album has no moving cover
		expect(asked).toHaveLength(5);
	});

	test("when only the logo fails, the covers stay and only its page is asked for again", async () => {
		knowing("fails.json");
		let fail = true;
		answer(({ pathname }) =>
			pathname.endsWith("/search") ? new Response(page([{ items: [album("7", "After Hours", "The Weeknd")] }]))
			: pathname === "/us/album/7" ? new Response(page([{ items: [{ ...by(["55", "The Weeknd"]), videoArtwork: { dictionary: { motionDetailSquare: { video: `https://mvod.itunes.apple.com${path("P1")}` } } } }] }]))
			: fail ? new Response("", { status: 500 }) : new Response(logoPage()));
		await learnPlaying(video);
		expect(shownSongInfo(url)).toMatchObject({ movingCover: { square: path("P1") }, artistLogo: null });
		fail = false;
		asked = [];
		const now = Date.now;
		Date.now = () => now() + 61_000;
		try {
			await learnPlaying(video);
		} finally {
			Date.now = now;
		}
		expect(shownSongInfo(url)?.artistLogo?.width).toBe(6090);
		expect(asked).toHaveLength(1);
	});

	test("a song by two shows neither's logo, one with a guest the main artist's", async () => {
		answer(apple(() => new Response(logoPage())));
		for (const [artist, has] of [["The Weeknd & Ariana Grande", false], ["The Weeknd feat. Daft Punk", true]] as const) {
			knowing(`two-${has}.json`, { ...info, artist });
			await learnPlaying(video);
			expect(!!shownSongInfo(url)?.artistLogo).toBe(has);
		}
	});

	test("after a refusal it is left alone, and the song has its normal info", async () => {
		knowing("b.json");
		answer(() => new Response("", { status: 403 }));
		await learnPlaying(video);
		await learnPlaying(video);
		expect(shownSongInfo(url)).toMatchObject({ title: "Blinding Lights", movingCover: null });
		expect(asked).toHaveLength(1);
	});
});

test("a song's levels are worked out once, and only for one that is on disk whole", async () => {
	const dir = mkdtempSync(join(tmpdir(), "levels-"));
	const program = join(dir, "program");
	writeFileSync(program, `#!/bin/sh\necho x >> "${dir}/runs"\nprintf '%s' "$*"\n`);
	chmodSync(program, 0o755);
	const binary = { path: () => program, enabled: () => true, available: () => true };
	writeFileSync(join(dir, "loading.temp.music"), "x");
	writeFileSync(join(dir, "whole.music"), "x");
	expect(await songLevels("loading", 0, 0, dir, binary)).toBeNull();
	expect(await songLevels("whole", 0, 0, dir, { ...binary, available: () => false })).toBeNull();
	await songLevels("whole", 2, 0, dir, binary);
	expect(String(await songLevels("whole", 2, 0, dir, binary))).toBe(`--cache-dir ${dir} --levels whole --part 2`);
	expect(await Bun.file(join(dir, "runs")).text()).toBe("x\n");
	rmSync(dir, { recursive: true });
});
