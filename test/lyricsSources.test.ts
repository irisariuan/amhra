import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourcePage } from "../commands/slash/lyrics";
import { forgetLyrics, lyricsDelayMs, setLyricsDelayMs } from "../lib/lyrics";
import { defaultSource, findTrackLyrics, isSourceOf, orderCaptions, wordsOfTrack, type LyricsSource } from "../lib/lyricsSources";
import { choiceOf, languageFit, preferredSources, readChoice } from "../lib/lyricsChoice";
import { provideSetting, readSetting } from "../lib/setting";
import { captionLabel, captionLines, captionTracks, musicLyrics, searchMusicLyrics } from "../lib/youtubeLyrics";

/** Lyrics from several sources: what YouTube answers is read right, and one source failing does not hide the others. */

const realFetch = globalThis.fetch;
const setting = readSetting();
beforeEach(() => provideSetting({ ...setting, NATIVE_FETCH_BIN: "/nowhere/amhra-fetch" }));
afterEach(() => {
	globalThis.fetch = realFetch;
	provideSetting(setting);
	forgetLyrics();
});

const VIDEO = "dQw4w9WgXcQ";
const SONG = "aaaaaaaaaaa";
const track = { url: `https://www.youtube.com/watch?v=${VIDEO}`, title: "Artist - Song (Official Video)", channel: "Artist", durationInSec: 200 };

const artist = (name: string, id: string) => ({ text: name, navigationEndpoint: { browseEndpoint: { browseId: id } } });
const next = (title: string, length: string, lyricsId: string) => ({
	responseContext: { visitorData: "someone" },
	tabs: [{ tabRenderer: { endpoint: { browseEndpoint: { browseId: lyricsId } } } }],
	panel: { playlistPanelVideoRenderer: { title: { runs: [{ text: title }] }, longBylineText: { runs: [artist("Artist", "UC1"), { text: " • " }] }, lengthText: { runs: [{ text: length }] } } },
});
const result = (videoId: string, title: string, artistId: string, length: string) => ({
	musicResponsiveListItemRenderer: {
		overlay: { videoId },
		flexColumns: [{ runs: [{ text: title }] }, { runs: [artist("Artist", artistId), { text: " • " }, { text: length }] }].map((text) => ({
			musicResponsiveListItemFlexColumnRenderer: { text },
		})),
	},
});
const NO_LYRICS = { messageRenderer: { text: { runs: [{ text: "Lyrics not available" }] } } };
const caption = (vssId: string, languageCode: string, kind?: string) => ({
	vssId, languageCode, kind, name: { runs: [{ text: languageCode }] }, baseUrl: `https://www.youtube.com/api/timedtext?lang=${vssId}`,
});

interface Answers {
	lrclib?: object[] | null;
	lyrics?: string[];
	captions?: object[] | null;
	songLength?: string;
	/** How long YouTube's player takes to answer */
	playerMs?: number;
	/** YouTube Music's Android client fails */
	timesDown?: boolean;
	/** Subtitles are listed but cannot be read */
	textDown?: boolean;
	/** How long the subtitles' words take */
	textMs?: number;
}

/** Stands in for LRCLIB (null: down) and YouTube (`captions` null: refused). `lyrics` are the pages that have words. */
function answer({ lrclib = [], lyrics = [], captions = [], songLength = "3:20", playerMs = 0, timesDown = false, textDown = false, textMs = 0 }: Answers) {
	const asked: string[] = [];
	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		const url = new URL(input);
		const body = init?.body ? JSON.parse(String(init.body)) : {};
		const endpoint = url.pathname.split("/").at(-1)!;
		asked.push(url.hostname === "lrclib.net" ? "lrclib" : endpoint === "timedtext" ? `timedtext ${url.searchParams.get("lang")}` : endpoint);
		if (url.hostname === "lrclib.net") return lrclib ? Response.json(lrclib) : new Response("", { status: 404 });
		if (endpoint === "next") return Response.json(body.videoId === SONG ? next("Song", songLength, "MPLYsong") : next("Song (Official Video)", "3:20", "MPLYvideo"));
		if (endpoint === "search") return Response.json([result("bbbbbbbbbbb", "Song", "UC2", "3:20"), result(SONG, "Song", "UC1", songLength)]);
		if (endpoint === "browse") {
			if (timesDown && body.context.client.clientName !== "WEB_REMIX") return new Response("", { status: 500 });
			if (!lyrics.includes(body.browseId)) return Response.json(NO_LYRICS);
			return Response.json(
				body.context.client.clientName === "WEB_REMIX"
					? { musicDescriptionShelfRenderer: { description: { runs: [{ text: "one\r\n\r\ntwo" }] }, footer: { runs: [{ text: "Source: Musixmatch" }] } } }
					: { lyricsData: { timedLyricsData: [["♪", "0"], ["one", "1000"], ["two", "2000"]].map(([lyricLine, startTimeMilliseconds]) => ({ lyricLine, cueRange: { startTimeMilliseconds } })) } },
			);
		}
		if (endpoint === "player") await new Promise((resolve) => setTimeout(resolve, playerMs));
		if (endpoint === "player")
			return Response.json(captions
				? { playabilityStatus: { status: "OK" }, captions: { playerCaptionsTracklistRenderer: { captionTracks: captions } } }
				: { playabilityStatus: { status: "LOGIN_REQUIRED" } });
		await new Promise((resolve) => setTimeout(resolve, textMs));
		if (textDown) return new Response("", { status: 429 });
		return Response.json({ events: [{ tStartMs: 500, dDurationMs: 900, segs: [{ utf8: url.searchParams.get("lang") }] }] });
	}) as unknown as typeof fetch;
	return asked;
}

const LRCLIB_SONG = { id: 1, trackName: "Song", artistName: "Artist", duration: 200, plainLyrics: "from lrclib", syncedLyrics: null };

describe("YouTube Music", () => {
	test("gives the words with their verses, the times, and who they are from", async () => {
		answer({ lyrics: ["MPLYvideo"] });
		expect(await musicLyrics(VIDEO)).toMatchObject({
			plain: "one\n\ntwo", credit: "Musixmatch", artistName: "Artist",
			synced: [{ time: 0, text: "" }, { time: 1000, text: "one" }, { time: 2000, text: "two" }],
		});
	});

	test("a video without lyrics gets those of the same artist's song", async () => {
		answer({ lyrics: ["MPLYsong"] });
		expect((await musicLyrics(VIDEO))?.synced).toHaveLength(3);
	});

	test("but not the times, when that is not as long as the video", async () => {
		answer({ lyrics: ["MPLYsong"], songLength: "3:00" });
		expect(await musicLyrics(VIDEO)).toMatchObject({ plain: "one\n\ntwo", synced: null });
	});

	test("words whose times could not be asked for are asked again after a while", async () => {
		answer({ lyrics: ["MPLYvideo"], timesDown: true });
		expect((await findTrackLyrics(track)).lyrics).toMatchObject({ synced: null, incomplete: true });
		answer({ lyrics: ["MPLYvideo"] });
		const now = Date.now();
		const clock = spyOn(Date, "now").mockReturnValue(now + 6 * 60 * 1000);
		try {
			expect((await findTrackLyrics(track)).lyrics?.synced).toHaveLength(3);
		} finally {
			clock.mockRestore();
		}
	});

	test("a search for signs alone finds nothing", async () => {
		answer({ lyrics: ["MPLYsong"] });
		expect(await searchMusicLyrics("!!!")).toBeNull();
	});

	test("nothing when neither has any", async () => {
		answer({});
		expect(await musicLyrics(VIDEO)).toBeNull();
	});
});

describe("subtitles", () => {
	test("are read as lines, without notes, sounds and repeats", () => {
		const line = (tStartMs: number, dDurationMs: number, utf8: string, more = {}) => ({ tStartMs, dDurationMs, segs: [{ utf8 }], ...more });
		expect(captionLines({ events: [
			{ tStartMs: 0, dDurationMs: 9000 },
			line(1000, 500, "[♪♪♪]"),
			line(2000, 1000, "♪ You know the rules\nand so do I ♪"),
			line(2200, 800, "You know the rules and so do I"),
			line(3000, 10, "\n", { aAppend: 1 }),
			line(9000, 1000, "Never"),
			line(10_000, 1000, "[Music]"),
		] })).toEqual([
			{ time: 2000, text: "You know the rules and so do I" },
			{ time: 3000, text: "" },
			{ time: 9000, text: "Never" },
			{ time: 10_000, text: "" },
		]);
		expect(captionLines({ events: [line(0, 500, "[Music]")] })).toEqual([]);
		expect(captionLines({})).toEqual([]);
	});

	test("the sung language comes first, and automatic ones last", () => {
		const tracks = captionTracks({ captionTracks: [caption("a.ko", "ko", "asr"), caption(".en", "en"), caption(".ko", "ko"), {}] });
		expect(orderCaptions(tracks).map((t) => t.id)).toEqual([".ko", ".en", "a.ko"]);
	});

	test("a name says more than the language only when it does", () => {
		expect(captionLabel({ name: "Japanese - Romaji", language: "ja" })).toBe("Romaji");
		expect(captionLabel({ name: "English - en", language: "en" })).toBeNull();
		expect(captionLabel({ name: "English", language: "en" })).toBeNull();
	});
});

describe("several sources", () => {
	const source = (id: string, synced: boolean, kind = id): LyricsSource => ({ id, kind: kind as LyricsSource["kind"], synced });

	test("lines that follow the song are shown first, and subtitles only when nothing else has words", () => {
		expect(defaultSource([source("lrclib", true), source("youtube-music", true)])).toBe("lrclib");
		expect(defaultSource([source("lrclib", false), source("youtube-music", true)])).toBe("youtube-music");
		expect(defaultSource([source("lrclib", false), source("captions:.en", true, "captions")])).toBe("lrclib");
		expect(defaultSource([source("captions:.en", true, "captions")])).toBe("captions:.en");
		expect(defaultSource([])).toBeNull();
	});

	test("all are listed, and only the subtitles that were chosen are read", async () => {
		const asked = answer({ lrclib: [LRCLIB_SONG], lyrics: ["MPLYvideo"], captions: [caption(".en", "en"), caption(".ja", "ja")] });
		const found = await findTrackLyrics(track);
		expect(found.sources.map((s) => s.id)).toEqual(["lrclib", "youtube-music", "captions:.en", "captions:.ja"]);
		expect(found.source).toBe("youtube-music");
		expect(asked.filter((a) => a.startsWith("timedtext"))).toEqual([]);

		const ja = await findTrackLyrics(track, "captions:.ja");
		expect(ja).toMatchObject({ source: "captions:.ja", lyrics: { plain: ".ja" } });
		expect(asked.filter((a) => a.startsWith("timedtext"))).toEqual(["timedtext .ja"]);
		expect(asked.filter((a) => a === "player")).toHaveLength(1);
		// One the song does not have
		expect((await findTrackLyrics(track, "captions:.xx")).source).toBe("youtube-music");
	});

	test("words are not held up by slow subtitles, which come later", async () => {
		answer({ lrclib: [LRCLIB_SONG], captions: [caption(".en", "en")], playerMs: 2500 });
		const start = Date.now();
		const found = await findTrackLyrics(track);
		expect(Date.now() - start).toBeLessThan(2200);
		expect(found).toMatchObject({ source: "lrclib", more: true });
		const all = await findTrackLyrics(track, "lrclib", true);
		expect(all.sources.map((s) => s.id)).toEqual(["lrclib", "captions:.en"]);
		expect(all.more).toBeUndefined();
	});

	test("subtitles that were asked for are waited for", async () => {
		answer({ lrclib: [LRCLIB_SONG], captions: [caption(".en", "en")], playerMs: 1800 });
		expect((await findTrackLyrics(track, "captions:.en")).source).toBe("captions:.en");
	});

	test("only sources a song has are known by name", async () => {
		answer({ captions: [caption(".en", "en")] });
		expect(await isSourceOf(track.url, "youtube-music")).toBe(true);
		expect(await isSourceOf(track.url, "captions:.en")).toBe(true);
		expect(await isSourceOf(track.url, "captions:.made-up")).toBe(false);
	});

	test("one that is down or refused does not hide the others, nor is it asked again at each switch", async () => {
		const asked = answer({ lrclib: null, lyrics: ["MPLYvideo"], captions: null });
		expect((await findTrackLyrics(track)).sources.map((s) => s.id)).toEqual(["youtube-music"]);
		await findTrackLyrics(track, "youtube-music");
		expect(asked.filter((a) => a === "player")).toHaveLength(1);
	});

	test("with nothing found, LRCLIB being down is not the same as no lyrics", async () => {
		answer({ lrclib: null });
		await expect(findTrackLyrics(track)).rejects.toThrow();
		forgetLyrics();
		answer({});
		expect(await findTrackLyrics(track)).toEqual({ sources: [], source: null, lyrics: null });
	});

	test("an instrumental stays one, with what a machine heard in it to choose", async () => {
		answer({ lrclib: [{ ...LRCLIB_SONG, plainLyrics: null, instrumental: true }], captions: [caption("a.en", "en", "asr")] });
		const found = await findTrackLyrics(track);
		expect(found).toMatchObject({ source: null, lyrics: { instrumental: true } });
		expect(found.sources).toHaveLength(1);
	});

	test("the AI review reads LRCLIB's alone when it has them, and never what a machine heard", async () => {
		const asked = answer({ lrclib: [LRCLIB_SONG] });
		expect((await wordsOfTrack(track))?.plain).toBe("from lrclib");
		expect(asked.every((a) => a === "lrclib")).toBe(true);
		forgetLyrics();
		answer({ captions: [caption("a.en", "en", "asr")] });
		expect(await wordsOfTrack(track)).toBeNull();
		forgetLyrics();
		answer({ captions: [caption("a.en", "en", "asr"), caption(".en", "en")] });
		expect((await wordsOfTrack(track))?.plain).toBe(".en");
	});

	test("each source keeps its own delay", () => {
		const file = join(mkdtempSync(join(tmpdir(), "lyrics-")), "delay.json");
		setLyricsDelayMs(track.url, 500, file);
		setLyricsDelayMs(track.url, -300, file, "captions:.ja");
		expect(lyricsDelayMs(track.url, file)).toBe(500);
		expect(lyricsDelayMs(track.url, file, "captions:.ja")).toBe(-300);
		expect(lyricsDelayMs(track.url, file, "youtube-music")).toBe(lyricsDelayMs("https://youtu.be/other", file));
	});

	test("a menu with more than Discord takes is turned page by page, and round again", () => {
		const many = Array.from({ length: 30 }, (_, i) => source(`captions:.${i}`, true, "captions"));
		expect(sourcePage(many.slice(0, 24), 3)).toEqual({ shown: many.slice(0, 24), more: false });
		expect(sourcePage(many, 0)).toEqual({ shown: many.slice(0, 23), more: true });
		expect(sourcePage(many, 1).shown).toEqual(many.slice(23));
		expect(sourcePage(many, 2).shown).toEqual(many.slice(0, 23));
	});
});

describe("whose lyrics come first for someone", () => {
	const captions = [caption(".en", "en"), caption(".zh-Hans", "zh-Hans"), caption(".zh-TW", "zh-TW"), caption("a.ja", "ja", "asr")];
	const all = { lrclib: [LRCLIB_SONG], lyrics: ["MPLYvideo"], captions };
	const first = async (prefs: Parameters<typeof findTrackLyrics>[3]) => (await findTrackLyrics(track, null, false, prefs)).source;

	test("subtitles a person made in their language, and not automatic ones", async () => {
		answer(all);
		expect(await first({ language: "zh-TW" })).toBe("captions:.zh-TW");
		expect(await first({ language: "zh-CN" })).toBe("captions:.zh-Hans");
		expect(await first({ language: "en-GB" })).toBe("captions:.en");
		expect(await first({ language: "ja" })).toBe("youtube-music");
		expect(await first({ language: "nonsense!" })).toBe("youtube-music");
	});

	test("what they picked before their language, when the song has it", async () => {
		answer(all);
		expect(await first({ language: "zh-TW", choice: { kind: "lrclib" } })).toBe("lrclib");
		expect(await first({ language: "zh-TW", choice: { kind: "captions", language: "ja", auto: true } })).toBe("captions:a.ja");
		expect(await first({ language: "zh-TW", choice: { kind: "captions", language: "ko" } })).toBe("captions:.zh-TW");
		// A person's Japanese is not a machine's
		expect(await first({ choice: { kind: "captions", language: "ja" } })).toBe("youtube-music");
	});

	test("subtitles YouTube won't give are passed over, unless asked for by name", async () => {
		answer({ ...all, textDown: true });
		expect(await first({ language: "zh-TW" })).toBe("youtube-music");
		await expect(findTrackLyrics(track, "captions:.zh-TW")).rejects.toThrow();
	});

	test("which is remembered, but picking them by name tries again", async () => {
		const asked = answer({ ...all, textDown: true });
		await first({ language: "zh-TW" });
		await first({ language: "zh-TW" });
		expect(asked.filter((what) => what.startsWith("timedtext"))).toHaveLength(1);
		answer(all);
		expect((await findTrackLyrics(track, "captions:.zh-TW")).lyrics?.plain).toBe(".zh-TW");
	});

	test("words that are here do not wait for slow subtitles, which come when asked again", async () => {
		answer({ ...all, textMs: 2500 });
		const start = performance.now();
		const early = await findTrackLyrics(track, null, false, { language: "zh-TW" });
		expect(performance.now() - start).toBeLessThan(2300);
		expect(early).toMatchObject({ source: "youtube-music", more: true });
		const late = await findTrackLyrics(track, null, true, { language: "zh-TW" });
		expect(late.source).toBe("captions:.zh-TW");
		expect(late.more).toBeUndefined();
	});

	test("an instrumental stays one, whatever a machine heard and they picked before", async () => {
		answer({ lrclib: [{ ...LRCLIB_SONG, plainLyrics: null, instrumental: true }], captions: [caption("a.en", "en", "asr")] });
		const found = await findTrackLyrics(track, null, false, { choice: { kind: "captions", language: "en", auto: true } });
		expect(found).toMatchObject({ source: null, lyrics: { instrumental: true } });
		expect(found.sources).toHaveLength(1);
	});

	test("picked subtitles are waited for longer", async () => {
		answer({ ...all, playerMs: 2000 });
		expect(await first({ choice: { kind: "captions", language: "en" } })).toBe("captions:.en");
	});

	test("a pick is told apart by its name, and read back only when it is one", () => {
		const of = (id: string, label: string | null): LyricsSource => ({ id, kind: "captions", synced: true, language: "ja", label });
		const sources = [of("plain", null), of("romaji", "Romaji")];
		expect(preferredSources(sources, { choice: choiceOf(sources[1]) })).toEqual(["romaji"]);
		expect(preferredSources(sources, { choice: choiceOf(sources[0]) })).toEqual(["plain"]);
		expect(readChoice(choiceOf(sources[1]))).toEqual({ kind: "captions", language: "ja", label: "Romaji" });
		expect(readChoice({ kind: "captions" })).toBeNull();
		expect(readChoice("lrclib")).toBeNull();
		expect(languageFit("pt-BR", "pt-BR")).toBeGreaterThan(languageFit("pt-BR", "pt-PT"));
		expect(languageFit("en", "ja")).toBe(0);
	});
});
