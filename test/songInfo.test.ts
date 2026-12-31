import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { forgetMusicNames } from "../lib/youtubeLyrics";
import {
	guessOf,
	namesOf,
	pickRecording,
	readGenres,
	readRecordings,
	type Recording,
	searchFor,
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
			mainArtist: "米津玄師",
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
		expect(searchFor({ id: "x", title: "Lemon" })).toBeNull();
		expect(searchFor({ id: "x", title: "A OR", channel: "X AND (Y)" })).toBe('(recording:("A OR") AND artist:(x and y))');
	});

	// Titles as these uploads have them, with the names MusicBrainz has
	const by = (title: string, name: string, ms: number) => recording({ title, length: ms, "artist-credit": [{ name, artist: { id: name, name } }] });
	test.each([
		["IU(아이유) _ Through the Night(밤편지) MV", "1theK (원더케이)", 256, by("밤편지", "아이유", 253_000)],
		["周杰倫 Jay Chou【晴天 Sunny Day】-Official Music Video", "周杰倫 Jay Chou", 270, by("晴天", "周杰倫", 269_000)],
		["NewJeans (뉴진스) 'Ditto' Official MV (side A)", "HYBE LABELS", 326, by("Ditto", "NewJeans", 185_000)],
		["Lemon / 米津玄師 covered by 春茶", "春茶", 250, by("Lemon", "米津玄師", 256_000)],
	])("%s", (title, channel, durationInSec, item) => {
		expect(pickRecording(read(item), { id: "x", title, channel, durationInSec })).not.toBeNull();
	});

	test("a short name inside a longer word is not the artist", () => {
		const song = { id: "x", title: "Palette", channel: "Genius", durationInSec: 217 };
		expect(pickRecording(read(by("Palette", "IU", 217_000)), song)).toBeNull();
	});

	const live = (id: string, title: string, album: string) =>
		({ ...by(title, "back number", 297_000), id, releases: [{ title: album, status: "Official", "release-group": { id: album, "primary-type": "Album", "secondary-types": ["Live"] } }] });

	test("words in brackets that many songs share are not a song's name", () => {
		const other = live("happy", "ハッピーエンド (Live at NISSAN STADIUM, 2026)", "Live");
		expect(pickRecording(read(other), { id: "x", title: "Suiheisen (Live at NISSAN STADIUM, 2026)", channel: "back number", durationInSec: 297 })).toBeNull();
		const first = by("猫 (From THE FIRST TAKE)", "DISH//", 270_000);
		expect(pickRecording(read(first), { id: "x", title: "DISH// - 沈丁花 (From THE FIRST TAKE)", channel: "DISH//", durationInSec: 270 })).toBeNull();
	});

	test("a live take that is known itself is told apart from the song, with its own album", () => {
		const song = { id: "x", title: "水平線 (Live at NISSAN STADIUM, 2026)", channel: "back number", durationInSec: 297 };
		const studio = { ...by("水平線", "back number", 288_000), id: "studio" };
		const found = read(studio, live("2020", "水平線 (live film 2020)", "Film"), live("2026", song.title, "Tour"));
		const info = toSongInfo(pickRecording(found, song)!, song, found);
		expect(info).toMatchObject({ recording: "2026", album: "Tour", altered: true, take: true });
		const longer = { ...song, durationInSec: 420 };
		expect(toSongInfo(pickRecording(found, longer)!, longer, found).take).toBeUndefined();
		const cover = { ...song, title: "水平線 (covered by Someone)", channel: "back number" };
		expect(toSongInfo(pickRecording(found, cover)!, cover, found).take).toBeUndefined();
	});

	test("a recording that only has the artist's name in its title is not the song", () => {
		const about = (title: string, name: string) => pickRecording(read(by(title, name, 300_000)), { id: "x", title: `${name} - Unknown Song`, channel: name, durationInSec: 300 });
		expect(about("Behind The Scenes from Official髭男dism one-man tour", "Official髭男dism")).toBeNull();
		expect(about("米津玄師 Interview", "米津玄師")).toBeNull();
		expect(about("King Gnu", "King Gnu")).toBeNull();
		const undashed = { id: "x", title: "Nope 米津玄師", channel: "米津玄師", durationInSec: 300 };
		expect(pickRecording(read(by("米津玄師 Interview", "米津玄師", 300_000)), undashed)).toBeNull();
		expect(pickRecording(read(by("Nope", "米津玄師", 300_000)), undashed)).not.toBeNull();
		expect(pickRecording(read(by("Black Sabbath", "Black Sabbath", 380_000)), { id: "x", title: "Black Sabbath - Black Sabbath", channel: "Black Sabbath", durationInSec: 380 })).not.toBeNull();
	});

	test("a remaster's year is the song's first", () => {
		const remaster = recording({ id: "r2", "first-release-date": "2024-01-01" });
		expect(toSongInfo(read(remaster)[0]!, video, read(remaster, recording())).year).toBe(2018);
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
			// Left over from a test file before this one: a download still asks YouTube
			if (!/musicbrainz|coverartarchive|lrclib/.test(String(input))) return new Response("", { status: 404 });
			asked.push({ url: decodeURIComponent(String(input)), at: Date.now(), agent: new Headers(init?.headers).get("user-agent") });
			return reply(String(input));
		}) as typeof fetch;
	}
	const usual = (url: string) =>
		url.includes("coverartarchive")
			? new Response(null, { status: 307, headers: { location: "https://archive.org/x.jpg" } })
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

	test("the playing song is asked about once, without waiting a second between, and kept over a restart", async () => {
		answer(usual);
		await Promise.all([learnPlaying(video), learnSong(video)]);
		while (!shownSongInfo(url)?.coverId) await Bun.sleep(20);
		expect(shownSongInfo(url)).toMatchObject({ title: "Lemon", artist: "米津玄師", album: "STRAY SHEEP", year: 2018, genres: ["j-pop"], coverId: "g2" });
		expect(asked).toHaveLength(3);
		expect(asked[2]!.at - asked[0]!.at).toBeLessThan(1_000);
		expect(asked[0]!.agent).toContain("github.com/irisariuan/amhra");

		flushSongInfo();
		const file = join(dir, `${files - 1}.json`);
		expect(readFileSync(file, "utf8")).toContain("Lemon");
		useSongInfoFile(file);
		await learnPlaying(video);
		expect(asked).toHaveLength(3);
	});

	describe("a song whose title on YouTube is a translation", () => {
		const song = { id: "aaaaaaaaaaa", title: "Dao Dai", channel: "Jolin Tsai - Topic", durationInSec: 256 };
		const credit = [{ name: "蔡依林", artist: { id: YONEZU, name: "蔡依林", aliases: [{ name: "Jolin Tsai" }] } }];
		const panel = (hl: string, kind: string) => ({
			playlistPanelVideoRenderer: {
				videoId: song.id,
				title: { runs: [{ text: hl === "zh-TW" ? "倒帶" : "倒帶 - Dao Dai" }] },
				longBylineText: { runs: [{ text: "Jolin Tsai", navigationEndpoint: { browseEndpoint: { browseId: "UC1" } } }] },
				navigationEndpoint: { watchEndpoint: { watchEndpointMusicSupportedConfigs: { watchEndpointMusicConfig: { musicVideoType: kind } } } },
			},
		});
		let languages: string[] = [];
		function youTube(reply: (hl: string) => Response) {
			answer((asking) => Response.json({ recordings: asking.includes(encodeURIComponent("倒帶")) ? [recording({ title: "倒帶", "artist-credit": credit })] : [] }));
			const others = globalThis.fetch;
			globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
				if (!String(input).includes("/youtubei/v1/next")) return others(input, init);
				const { hl } = JSON.parse(String(init?.body)).context.client;
				languages.push(hl);
				return reply(hl);
			}) as typeof fetch;
		}
		beforeEach(() => {
			languages = [];
			forgetMusicNames();
		});

		test("is looked up by the original too", async () => {
			youTube((hl) => Response.json(panel(hl, "MUSIC_VIDEO_TYPE_ATV")));
			await learnSong(song);
			expect(knownSong(song.id)?.title).toBe("倒帶");
			expect(languages.sort()).toEqual(["ja", "ko", "zh-TW"]);
			expect(asked).toHaveLength(2);
		});

		test("is not, where it is anyone's upload", async () => {
			youTube((hl) => Response.json(panel(hl, "MUSIC_VIDEO_TYPE_UGC")));
			await learnSong(song);
			expect(knownSong(song.id)).toBeNull();
			expect(asked).toHaveLength(1);
		});

		test("is asked about again soon when YouTube does not answer", async () => {
			youTube(() => new Response("", { status: 429 }));
			await learnSong(song);
			expect(knownSong(song.id)).toBeNull();
			const now = Date.now;
			try {
				Date.now = () => now() + 61 * 60_000;
				expect(knownSong(song.id)).toBeUndefined();
			} finally {
				Date.now = now;
			}
		});
	});

	test("a name in one language is asked for with the artist's name in every one", () => {
		const musicNames = [{ track: "VERY NICE", artist: "SEVENTEEN" }, { track: "아주 NICE", artist: "세븐틴" }];
		expect(searchFor({ id: "aaaaaaaaaaa", title: "VERY NICE", channel: "SEVENTEEN - Topic", musicNames })).toBe(
			'(recording:("아주 NICE" OR "NICE" OR "아주" OR "VERY NICE") AND artist:(seventeen 세븐틴))',
		);
	});

	test("a search by hand starts with the original name, not with a translation of it", () => {
		const guess = (title: string, channel: string, ...names: [string, string][]) =>
			guessOf({ id: "aaaaaaaaaaa", title, channel, musicNames: names.map(([track, artist]) => ({ track, artist })) });
		expect(guess("Kimino Koibitoni Nattara", "back number - Topic", ["君の恋人になったら", "back number"])).toEqual({ track: "君の恋人になったら", artist: "back number" });
		const queen: [string, string][] = [["ボヘミアン・ラプソディ", "クイーン"], ["Bohemian Rhapsody", "Queen"]];
		expect(guess("Queen – Bohemian Rhapsody (Official Video Remastered)", "Queen Official", ...queen)).toEqual({ track: "Bohemian Rhapsody", artist: "Queen" });
		expect(guess("Bohemian Rhapsody", "Queen - Topic", ...queen)).toEqual({ track: "Bohemian Rhapsody", artist: "Queen" });
		expect(guess("Hello", "Adele - Topic")).toEqual({ track: "Hello", artist: "Adele" });
	});

	test("YouTube Music calling a studio video a live one does not make it one", () => {
		const studio = recording({ title: "水平線" });
		const live = recording({ id: "r2", title: "水平線 (Live at X)" });
		const musicNames = [{ track: "水平線 (Live at X)", artist: "米津玄師" }];
		const pick = (title: string) => pickRecording(read(live, studio), { id: "aaaaaaaaaaa", title, channel: "米津玄師", durationInSec: 256, musicNames })?.id;
		expect(pick("米津玄師 - 水平線")).toBe("r1");
		expect(pick("Suiheisen (Live at X)")).toBe("r2");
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

	test("what an older version saved is asked for again, and what it found counts until then", async () => {
		answer(usual);
		const file = join(dir, `${files++}.json`);
		const at = Date.now();
		writeFileSync(file, JSON.stringify({ songs: { [video.id]: { at, value: null }, aaaaaaaaaaa: { at, value: { title: "Old" } } }, editions: { a: { at, value: null } } }));
		useSongInfoFile(file);
		expect(knownSong(video.id)).toBeUndefined();
		await learnSong(video);
		expect(knownSong(video.id)?.title).toBe("Lemon");
		expect(knownSong("aaaaaaaaaaa")?.title).toBe("Old");
		await learnSong({ ...video, id: "aaaaaaaaaaa" });
		expect(knownSong("aaaaaaaaaaa")?.title).toBe("Lemon");
		await learnSong({ ...video, id: "aaaaaaaaaaa" });
		expect(asked).toHaveLength(2);
	});

	test("after a refusal nothing is kept, and it is left alone for a while", async () => {
		answer(() => new Response("", { status: 500 }));
		await learnSong(video);
		await learnSong({ ...video, id: "aaaaaaaaaaa" });
		expect(knownSong(video.id)).toBeUndefined();
		expect(asked).toHaveLength(1);
	});

	test("a busy answer is asked again, however often within reason", async () => {
		const busy = (zone: string) => new Response("", { status: 503, headers: { "x-ratelimit-zone": zone, "retry-after": "0" } });
		answer((asking) => (asked.length <= 4 ? busy(asked.length % 2 ? "global" : "search") : usual(asking)));
		await learnSong(video);
		expect(knownSong(video.id)?.title).toBe("Lemon");
		expect(asked).toHaveLength(5);
	});

	test("a refusal for us, not for everyone, stops the burst and waits longer", async () => {
		const zone = { "x-ratelimit-zone": "address", "retry-after": "1" };
		answer((asking) => (asked.length <= 1 ? new Response("", { status: 503, headers: zone }) : usual(asking)));
		await learnSong(video);
		await Promise.all(["aaaaaaaaaaa", "bbbbbbbbbbb"].map((id) => learnSong({ ...video, id })));
		expect(asked).toHaveLength(4);
		// No burst: a second between each
		expect(asked[3]!.at - asked[2]!.at).toBeGreaterThanOrEqual(1_000);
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
		expect(asked[0]!.url).toContain('query=(recording:("Lemon") AND artist:(米津玄師))');
		expect(shownSongInfo(url)).toBeNull();
	});

	test("a quick lyrics search does not wait for the names, nor stand in for one that does", async () => {
		const lyric = { id: 7, trackName: "Lemon", artistName: "米津玄師", duration: 275, plainLyrics: "夢ならば" };
		answer((asking) => (asking.includes("lrclib") ? Response.json([lyric]) : usual(asking)));
		const track = { ...video, url };
		await lyricsForTrack(track, true);
		expect(asked.every((request) => request.url.includes("lrclib"))).toBe(true);
		await lyricsForTrack(track);
		expect(asked.some((request) => request.url.includes("musicbrainz"))).toBe(true);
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
