import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

/** Going on in a search: what yt-search found first, then YouTube's own next pages. */

const realFetch = globalThis.fetch;
const first = ["a1", "a2", "a3"];
mock.module("yt-search", () => ({
	default: async (query: string) => ({
		videos: query === "nothing" ? [] : first.map((videoId) => ({ videoId, title: `Song ${videoId}`, seconds: 60 })),
	}),
}));
const { forgetYouTubeLookups, searchYouTubePart } = await import("../lib/youtube");
const { parseSearch } = await import("../lib/youtubePlaylist");

const video = (id: string, length: string | null = "3:05") => ({
	videoRenderer: {
		videoId: id,
		title: { runs: [{ text: `Song ${id}` }] },
		shortBylineText: { runs: [{ text: "Artist", navigationEndpoint: { browseEndpoint: { browseId: "UC1" } } }] },
		thumbnail: { thumbnails: [{ url: `https://i.ytimg.com/vi/${id}/hq720.jpg` }] },
		...(length && { lengthText: { simpleText: length } }),
	},
});
const page = (ids: string[], token?: string) => ({
	contents: [
		{ itemSectionRenderer: { contents: ids.map((id) => video(id)) } },
		...(token ? [{ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } }] : []),
	],
});

/** What YouTube answers to a first search ("") and to each continuation; null refuses */
let pages: Record<string, unknown>;
let asked: string[];
beforeEach(() => {
	forgetYouTubeLookups();
	asked = [];
	pages = { "": page(["a1", "a2", "b1"], "two"), two: page(["b1", "b2"], "three"), three: page(["b3"]) };
	globalThis.fetch = (async (url: string, init?: RequestInit) => {
		if (!String(url).includes("/youtubei/v1/search")) return new Response("");
		const { continuation = "" } = JSON.parse(String(init?.body));
		asked.push(continuation);
		const answer = pages[continuation];
		return answer ? Response.json(answer) : new Response("Sorry", { status: 403 });
	}) as never;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

const ids = (part: { videos: { id: string }[] }) => part.videos.map(({ id }) => id);

describe("searchYouTubePart", () => {
	test("goes on page by page to the end, each video once", async () => {
		const found: string[] = [];
		let from: number | null = 0;
		while (from !== null) {
			const part = await searchYouTubePart("song", from, 2);
			found.push(...ids(part));
			from = part.next;
		}
		expect(found).toEqual(["a1", "a2", "a3", "b1", "b2", "b3"]);
		expect(asked).toEqual(["", "two", "three"]);
	});

	test("asks YouTube for more only once what is there is used up", async () => {
		const part = await searchYouTubePart("song", 0, 10);
		expect(ids(part)).toEqual(first);
		expect(part.next).toBe(3);
		await searchYouTubePart("song", 2, 10);
		expect(asked).toEqual([]);
	});

	test("two who ask at once share one page", async () => {
		const [one, two] = await Promise.all([searchYouTubePart("song", 3, 10), searchYouTubePart("Song ", 3, 10)]);
		expect(ids(one)).toEqual(["b1"]);
		expect(ids(two)).toEqual(["b1"]);
		expect(asked).toEqual([""]);
	});

	test("a page that fails can be asked for again", async () => {
		const { two } = pages;
		pages.two = null;
		await searchYouTubePart("song", 3, 10);
		expect(searchYouTubePart("song", 4, 10)).rejects.toThrow();
		await Bun.sleep(5);
		pages.two = two;
		expect(ids(await searchYouTubePart("song", 4, 10))).toEqual(["b2"]);
	});

	test("ends where pages bring nothing new, and where nothing was found", async () => {
		pages[""] = page(["a1"], "same");
		pages.same = page(["a2"], "same");
		expect(await searchYouTubePart("song", 3, 10)).toEqual({ videos: [], next: null });
		expect(asked).toHaveLength(3);
		expect(await searchYouTubePart("nothing", 0, 10)).toEqual({ videos: [], next: null });
	});

	test("stops at 200 videos", async () => {
		let n = 0;
		globalThis.fetch = (async () => Response.json(page(Array.from({ length: 20 }, () => `v${n++}`), "on"))) as never;
		let from: number | null = 0;
		let count = 0;
		while (from !== null) {
			const part = await searchYouTubePart("song", from, 20);
			count += part.videos.length;
			from = part.next;
		}
		expect(count).toBe(200);
	});
});

test("reads length, channel and picture, and leaves out what is live", () => {
	const { videos } = parseSearch({ contents: [video("x1", "1:02:03"), video("live", null)] });
	expect(videos).toEqual([
		{
			id: "x1",
			url: "https://www.youtube.com/watch?v=x1",
			title: "Song x1",
			durationInSec: 3723,
			channel: { name: "Artist", url: "https://www.youtube.com/channel/UC1" },
			thumbnails: [{ url: "https://i.ytimg.com/vi/x1/hq720.jpg" }],
		},
	]);
});
