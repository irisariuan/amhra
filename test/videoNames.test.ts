import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { cachedVideoDetails, forgetYouTubeLookups, getYouTubeVideoInfo, getYtdl } from "../lib/youtube";

const ID = "d5gf9dXbPi0";
const URL = `https://www.youtube.com/watch?v=${ID}`;

/** What ytdl-core hands back; YouTube's TV client leaves title and author out. */
function answer(title: string, author: string) {
	return {
		videoDetails: {
			id: ID,
			title,
			lengthSeconds: 211,
			isAgeRestricted: false,
			author: { id: "UC1", name: author, url: "https://www.youtube.com/channel/UC1" },
			thumbnails: [],
		},
	} as never;
}

const getInfo = spyOn(getYtdl(), "getInfo");
const fetching = spyOn(globalThis, "fetch");

beforeEach(() => {
	forgetYouTubeLookups();
	getInfo.mockReset();
	fetching.mockReset();
});
afterEach(() => forgetYouTubeLookups());
afterAll(() => {
	getInfo.mockRestore();
	fetching.mockRestore();
});

test("a complete answer is used as it is when the names cannot be looked up", async () => {
	getInfo.mockResolvedValue(answer("Song", "Singer"));
	fetching.mockRejectedValue(new Error("offline"));
	const { video_details } = await getYouTubeVideoInfo(URL);
	expect(video_details.title).toBe("Song");
	expect(video_details.channel.name).toBe("Singer");
});

test("the title is the one its uploader wrote, not YouTube's translation", async () => {
	getInfo.mockResolvedValue(answer("back number-Suiheisen", "back number"));
	fetching.mockResolvedValue(Response.json({ title: "back number - 水平線", author_name: "back number", author_url: "https://www.youtube.com/@backnumberchannel" }));
	expect((await getYouTubeVideoInfo(URL)).video_details.title).toBe("back number - 水平線");
});

test("a missing title and channel are looked up", async () => {
	getInfo.mockResolvedValue(answer("", ""));
	fetching.mockResolvedValue(Response.json({ title: "Song", author_name: "Singer", author_url: "https://www.youtube.com/@singer" }));
	const { video_details } = await getYouTubeVideoInfo(URL);
	expect(video_details.title).toBe("Song");
	expect(video_details.channel.name).toBe("Singer");
	expect(video_details.durationInSec).toBe(211);
	expect(String(fetching.mock.calls[0][0])).toContain(encodeURIComponent(URL));
	expect(cachedVideoDetails(URL)?.title).toBe("Song");
});

test("an answer that stays without a title is not kept", async () => {
	getInfo.mockResolvedValue(answer("", ""));
	fetching.mockResolvedValue(new Response("Unauthorized", { status: 401 }));
	expect((await getYouTubeVideoInfo(URL)).video_details.title).toBe("");
	expect(cachedVideoDetails(URL)).toBeNull();

	getInfo.mockResolvedValue(answer("Song", "Singer"));
	expect((await getYouTubeVideoInfo(URL)).video_details.title).toBe("Song");
});
