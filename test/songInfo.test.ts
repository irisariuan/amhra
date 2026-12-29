import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetLyrics, lyricsForTrack } from "../lib/lyrics";
import {
	flushSongInfo,
	knownSong,
	learnPlaying,
	learnSong,
	namesFor,
	newReleases,
	shownSongInfo,
	useSongInfoFile,
} from "../lib/songInfo";
import {
	namesOf,
	pickRecording,
	readGenres,
	readRecordings,
	type Recording,
	searchesFor,
	toNewReleases,
	toSongInfo,
	workKey,
} from "../lib/songInfoPlan";

/** MusicBrainz is stubbed, in the shape its search answers with. */

const YONEZU = "ec19fd3c-1324-4dc4-9cb8-6dd1c5b9ddf0";

function recording(overrides: Record<string, unknown> = {}) {
	return {
		id: "r1",
		title: "Lemon",
		length: 256_000,
		"first-release-date": "2018-03-14",
		"artist-credit": [
			{
				name: "米津玄師",
				artist: {
					id: YONEZU,
					name: "米津玄師",
					"sort-name": "Yonezu, Kenshi",
					aliases: [{ name: "Kenshi Yonezu", primary: true }, { name: "ハチ" }],
				},
			},
		],
		releases: [
			{ title: "Hits 2018", status: "Official", date: "2018-04-01", "release-group": { id: "g0", "primary-type": "Album", "secondary-types": ["Compilation"] } },
			{ title: "Lemon", status: "Official", date: "2018-03-14", "release-group": { id: "g1", "primary-type": "Single" } },
			{ title: "STRAY SHEEP", status: "Official", date: "2020-08-05", "release-group": { id: "g2", "primary-type": "Album" } },
		],
		...overrides,
	};
}
const read = (...items: object[]) => readRecordings({ recordings: items }) as Recording[];
const video = { id: "SX_ViT4Ra7k", title: "米津玄師 MV「Lemon」", channel: "Kenshi Yonezu 米津玄師", durationInSec: 275 };
const url = `https://www.youtube.com/watch?v=${video.id}`;

describe("matching", () => {
	test("a Japanese title finds its song, album and year", () => {
		const found = pickRecording(read(recording()), video);
		expect(toSongInfo(found!, video)).toEqual({
			recording: "r1",
			title: "Lemon",
			artist: "米津玄師",
			artistId: YONEZU,
			artistNames: ["Kenshi Yonezu"],
			album: "STRAY SHEEP",
			albumId: "g2",
			year: 2018,
		});
	});

	test("the same title by someone else is not it", () => {
		const other = recording({ "artist-credit": [{ name: "U2", artist: { id: "u2", name: "U2" } }] });
		expect(pickRecording(read(other), video)).toBeNull();
	});

	test("a longer title that has it inside needs the length to agree", () => {
		expect(pickRecording(read(recording({ title: "Lemonade" })), video)).toBeNull();
	});

	test("the studio recording beats a live one, unless the video is live", () => {
		const both = read(recording({ id: "live", disambiguation: "live, 2019", length: 275_000 }), recording({ length: 275_000 }));
		expect(pickRecording(both, video)?.id).toBe("r1");
		expect(pickRecording(both, { ...video, title: "米津玄師 - Lemon (Live)" })?.id).toBe("live");
	});

	test("a cover keeps the song's names but is marked", () => {
		const cover = { ...video, title: "米津玄師 - Lemon (covered by Someone)", channel: "Someone" };
		const info = toSongInfo(pickRecording(read(recording()), cover)!, cover);
		expect(info.altered).toBe(true);
		expect(workKey(info)).toBe(workKey(toSongInfo(read(recording())[0]!, video)));
	});

	test("names to search by include the artist's other script", () => {
		expect(namesOf(toSongInfo(read(recording())[0]!, video))).toEqual([
			{ track: "Lemon", artist: "米津玄師" },
			{ track: "Lemon", artist: "Kenshi Yonezu" },
		]);
	});

	test("nothing is asked without an artist, and orders to the search are taken out", () => {
		expect(searchesFor({ id: "x", title: "Lemon" })).toEqual([]);
		expect(searchesFor({ id: "x", title: 'A "B" OR', channel: "X AND (Y)" })).toEqual([
			'recording:"A B OR" AND artist:(x and y)',
		]);
	});
});

describe("answers", () => {
	test("broken recordings are skipped, a broken answer is no answer", () => {
		expect(read(recording(), { id: 5 })).toHaveLength(1);
		expect(readRecordings({ error: "x" })).toBeNull();
	});

	test("genres come most agreed on first", () => {
		expect(readGenres({ genres: [{ name: "rock", count: 1 }, { name: "j-pop", count: 9 }] })).toEqual(["j-pop", "rock"]);
	});

	test("new releases: newest first, one per title, no live takes or guest spots", () => {
		const dated = (id: string, title: string, date: string, more = {}) => recording({ id, title, "first-release-date": date, ...more });
		const guest = [{ name: "X", artist: { id: "x", name: "X" } }];
		const songs = read(
			dated("a", "Old", "2026-09-01"),
			dated("b", "New", "2026-12-01"),
			dated("c", "New", "2026-12-02"),
			dated("d", "Old (live)", "2026-12-03"),
			dated("e", "Year only", "2026"),
			dated("f", "Guest", "2026-12-04", { "artist-credit": guest }),
		);
		expect(toNewReleases(songs, YONEZU).map((song) => `${song.title} ${song.date}`)).toEqual(["New 2026-12-02", "Old 2026-09-01"]);
	});
});

describe("asking", () => {
	const dir = mkdtempSync(join(tmpdir(), "songInfo-"));
	const realFetch = globalThis.fetch;
	let files = 0;
	let asked: { url: string; at: number; agent: string | null }[] = [];

	function answer(reply: (url: string) => Response) {
		globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
			asked.push({ url: decodeURIComponent(String(input)), at: Date.now(), agent: new Headers(init?.headers).get("user-agent") });
			return reply(String(input));
		}) as typeof fetch;
	}
	const usual = (url: string) =>
		url.includes("coverartarchive")
			? Response.json({ images: [] })
			: url.includes("/artist/")
				? Response.json({ genres: [{ name: "j-pop", count: 3 }] })
				: Response.json({ recordings: [recording()] });

	beforeEach(() => {
		process.env.MUSICBRAINZ = "1";
		useSongInfoFile(join(dir, `${files++}.json`));
		asked = [];
	});
	afterEach(() => {
		process.env.MUSICBRAINZ = "0";
		globalThis.fetch = realFetch;
		forgetLyrics();
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	test("the playing song is asked about once, a second apart, and kept over a restart", async () => {
		answer(usual);
		await Promise.all([learnPlaying(video), learnSong(video)]);
		while (!shownSongInfo(url)?.coverId) await Bun.sleep(20);
		expect(shownSongInfo(url)).toMatchObject({ title: "Lemon", artist: "米津玄師", album: "STRAY SHEEP", year: 2018, genres: ["j-pop"], coverId: "g2" });
		expect(asked).toHaveLength(3);
		expect(asked[1]!.at - asked[0]!.at).toBeGreaterThanOrEqual(1_000);
		expect(asked[0]!.agent).toContain("github.com/irisariuan/amhra");

		flushSongInfo();
		const file = join(dir, `${files - 1}.json`);
		expect(readFileSync(file, "utf8")).toContain("Lemon");
		useSongInfoFile(file);
		await learnPlaying(video);
		expect(asked).toHaveLength(3);
	});

	test("a song it does not have is remembered as missing", async () => {
		answer(() => Response.json({ recordings: [] }));
		const short = { ...video, title: "Lemon", channel: "米津玄師" };
		await learnSong(short);
		expect(knownSong(video.id)).toBeNull();
		const before = asked.length;
		expect(await namesFor({ url, ...short })).toEqual([]);
		expect(asked).toHaveLength(before);
	});

	test("after a refusal nothing is kept, and it is left alone for a while", async () => {
		answer(() => new Response("", { status: 503 }));
		await learnSong(video);
		await learnSong({ ...video, id: "aaaaaaaaaaa" });
		expect(knownSong(video.id)).toBeUndefined();
		expect(asked).toHaveLength(1);
	});

	test("MUSICBRAINZ=0 asks nothing", async () => {
		process.env.MUSICBRAINZ = "0";
		answer(usual);
		await learnPlaying(video);
		expect(newReleases(YONEZU)).toBeUndefined();
		expect(asked).toHaveLength(0);
	});

	test("only names are sent, and a cover shows no info", async () => {
		answer(usual);
		await learnSong({ ...video, title: "Lemon cover", channel: "米津玄師" });
		expect(asked[0]!.url).toContain('query=recording:"Lemon cover" AND artist:(米津玄師)');
		expect(shownSongInfo(url)).toBeNull();
	});

	test("lyrics are searched by the real names first", async () => {
		answer((asking) =>
			asking.includes("lrclib")
				? Response.json([{ id: 7, trackName: "Lemon", artistName: "米津玄師", duration: 275, plainLyrics: "夢ならば", syncedLyrics: "[00:01.00]夢ならば" }])
				: usual(asking),
		);
		const lyrics = await lyricsForTrack({ url, title: video.title, channel: video.channel, durationInSec: video.durationInSec });
		expect(lyrics?.id).toBe(7);
		const search = asked.find((request) => request.url.includes("lrclib"))!.url;
		expect(search).toContain("track_name=Lemon&artist_name=米津玄師");
	});
});
