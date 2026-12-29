import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findMovingCover } from "../lib/movingCover";
import { pickAlbums, readAlbums, readMovingCover } from "../lib/movingCoverPlan";
import { learnPlaying, shownSongInfo, useSongInfoFile } from "../lib/songInfo";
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

	test("an artist's name has to be all of it", () => {
		const iu = { ...info, artist: "IU", mainArtist: "IU", artistNames: [], album: "Palette" };
		expect(names([album("1", "Palette", "Genius"), album("2", "Palette", "eill", "IU")], iu)).toEqual(["2"]);
	});
});

test("only videos from Apple's own address are taken", () => {
	expect(readMovingCover(albumPage())).toEqual({ square: path("P1"), tall: path("P2") });
	expect(readMovingCover(albumPage("evil.example"))).toBeNull();
	expect(readMovingCover(page([{ items: [{}] }]))).toBeNull();
	expect(() => readMovingCover("<html></html>")).toThrow();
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
	const knowing = (name: string) => {
		const file = join(dir, name);
		const kept = (value: unknown) => ({ at: Date.now(), value });
		writeFileSync(file, JSON.stringify({ songs: { [video.id]: kept(info) }, genres: { a: kept([]) }, covers: { g: kept(true) } }));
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
		expect(await findMovingCover(info)).toEqual({ square: path("P1"), tall: path("P2") });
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
