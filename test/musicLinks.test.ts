import { afterEach, describe, expect, test } from "bun:test";
import { Language } from "../lib/interaction";
import {
	insertIndexAfter,
	isMusicLink,
	isSpotifyHost,
	limiter,
	isoDuration,
	missedList,
	type MusicTrack,
	parseMusicLink,
	pickMatch,
	readApplePage,
	readItunesLookup,
	readSpotifyEmbed,
	readyRun,
	scoreCandidate,
	searchQueryFor,
} from "../lib/musicLinkPlan";
import { forgetMusicLinks, matchTracks, readMusicLink, resolveMusicLink } from "../lib/musicLinks";
import { firstMatch, type LinkRules, linkTitle, NO_LINK_RULES, queueRestOfLink } from "../lib/voice/musicLinkQueue";
import type { YouTubeVideo } from "../lib/youtube";

/**
 * Spotify and Apple Music links. The services' answers are stubbed in the
 * shapes they had when this was written, since a change in those shapes is
 * what would break it; YouTube matching is scored against made-up hits.
 */

const SP_ID = "4cOdK2wGLETKBW3PvgPWqT";
const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
	forgetMusicLinks();
});

describe("parseMusicLink", () => {
	test("Spotify tracks, albums and playlists", () => {
		expect(parseMusicLink(`https://open.spotify.com/track/${SP_ID}?si=abc`)).toEqual({
			service: "spotify",
			kind: "track",
			id: SP_ID,
			url: `https://open.spotify.com/track/${SP_ID}`,
		});
		expect(parseMusicLink(`https://open.spotify.com/intl-ja/album/${SP_ID}`)?.kind).toBe("album");
		expect(parseMusicLink(`https://open.spotify.com/embed/playlist/${SP_ID}`)?.kind).toBe("playlist");
		expect(parseMusicLink(`https://open.spotify.com/user/someone/playlist/${SP_ID}`)?.kind).toBe("playlist");
		expect(parseMusicLink(`spotify:track:${SP_ID}`)?.id).toBe(SP_ID);
	});

	test("refuses what has no fixed list of songs", () => {
		expect(parseMusicLink(`https://open.spotify.com/artist/${SP_ID}`)).toBeNull();
		expect(parseMusicLink(`https://open.spotify.com/episode/${SP_ID}`)).toBeNull();
		expect(parseMusicLink("https://open.spotify.com/track/short")).toBeNull();
		expect(parseMusicLink("never gonna give you up")).toBeNull();
		expect(parseMusicLink("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBeNull();
	});

	test("Apple Music albums, songs in albums, songs and playlists", () => {
		expect(parseMusicLink("https://music.apple.com/jp/album/some-album/1440857781")).toMatchObject({
			service: "appleMusic",
			kind: "album",
			id: "1440857781",
			country: "jp",
		});
		expect(parseMusicLink("https://music.apple.com/us/album/some-album/1440857781?i=1440857795")).toMatchObject({
			kind: "track",
			id: "1440857795",
		});
		expect(parseMusicLink("https://music.apple.com/us/song/a-song/1440857795")?.kind).toBe("track");
		expect(parseMusicLink("https://music.apple.com/us/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb")).toMatchObject({
			kind: "playlist",
			id: "pl.f4d106fed2bd41149aaacabb233eb5eb",
		});
		expect(parseMusicLink("https://music.apple.com/us/artist/someone/123")).toBeNull();
	});

	test("short links count as music links before they are followed", () => {
		expect(isMusicLink("https://spotify.link/AbCdEf")).toBe(true);
		expect(parseMusicLink("https://spotify.link/AbCdEf")).toBeNull();
	});
});

function nextData(entity: unknown) {
	return `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
		props: { pageProps: { state: { data: { entity } } } },
	})}</script></html>`;
}

describe("reading the services", () => {
	const playlist = parseMusicLink(`https://open.spotify.com/playlist/${SP_ID}`)!;
	const track = parseMusicLink(`https://open.spotify.com/track/${SP_ID}`)!;

	test("a Spotify embed playlist", () => {
		const html = nextData({
			type: "playlist",
			name: "Road trip",
			trackList: [
				{ title: "Song A", subtitle: "Artist 1, Artist 2", duration: 201_000 },
				{ title: "Song B", subtitle: "Artist 3", duration: 185_500 },
				{ subtitle: "no title" },
			],
		});
		expect(readSpotifyEmbed(html, playlist)).toEqual({
			link: playlist,
			title: "Road trip",
			tracks: [
				{ title: "Song A", artists: ["Artist 1", "Artist 2"], durationSec: 201 },
				{ title: "Song B", artists: ["Artist 3"], durationSec: 186 },
			],
		});
	});

	test("a Spotify embed track", () => {
		const html = nextData({ type: "track", name: "Solo", artists: [{ name: "Someone" }], duration: 90_000 });
		expect(readSpotifyEmbed(html, track)?.tracks).toEqual([
			{ title: "Solo", artists: ["Someone"], durationSec: 90 },
		]);
		expect(readSpotifyEmbed("<html></html>", track)).toBeNull();
	});

	test("an iTunes album lookup, put in album order", () => {
		const album = parseMusicLink("https://music.apple.com/us/album/x/1")!;
		const listing = readItunesLookup(
			{
				results: [
					{ wrapperType: "collection", collectionName: "The Album" },
					{ wrapperType: "track", kind: "song", trackName: "Two", artistName: "Band", trackTimeMillis: 120_000, discNumber: 1, trackNumber: 2 },
					{ wrapperType: "track", kind: "song", trackName: "One", artistName: "Band", trackTimeMillis: 60_000, discNumber: 1, trackNumber: 1 },
					{ wrapperType: "track", kind: "music-video", trackName: "Video" },
				],
			},
			album,
		);
		expect(listing?.title).toBe("The Album");
		expect(listing?.tracks.map((song) => song.title)).toEqual(["One", "Two"]);
	});

	test("an Apple Music playlist page, from the served data", () => {
		const link = parseMusicLink("https://music.apple.com/us/playlist/x/pl.abc")!;
		const served = [
			{
				data: {
					sections: [
						{ id: "playlist-detail-header-section", items: [{ title: "Chill Mix" }] },
						{
							itemKind: "trackLockup",
							items: [
								{ title: "Calm", artistName: "Ana", duration: 200_000 },
								{ title: "Quiet", artistName: "Ben", duration: 150_000 },
							],
						},
					],
				},
			},
		];
		const html = `<meta property="og:title" content="Fallback &amp; name"><script type="application/json" id="serialized-server-data">${JSON.stringify(served)}</script>`;
		expect(readApplePage(html, link)).toEqual({
			link,
			title: "Chill Mix",
			tracks: [
				{ title: "Calm", artists: ["Ana"], durationSec: 200 },
				{ title: "Quiet", artists: ["Ben"], durationSec: 150 },
			],
		});
	});

	test("an Apple Music playlist page, from the schema.org block", () => {
		const link = parseMusicLink("https://music.apple.com/us/playlist/x/pl.abc")!;
		const schema = {
			name: "Mix",
			track: [{ name: "Calm", duration: "PT3M20S", byArtist: { name: "Ana" } }],
		};
		const html = `<script id="schema:music-playlist" type="application/ld+json">${JSON.stringify(schema)}</script>`;
		expect(readApplePage(html, link)?.tracks).toEqual([{ title: "Calm", artists: ["Ana"], durationSec: 200 }]);
	});

	test("ISO lengths", () => {
		expect(isoDuration("PT3M25S")).toBe(205);
		expect(isoDuration("PT1H2M")).toBe(3720);
		expect(isoDuration("nope")).toBe(0);
	});

	test("readMusicLink fetches the embed page without API keys", async () => {
		const asked: string[] = [];
		globalThis.fetch = (async (url: string) => {
			asked.push(String(url));
			return new Response(nextData({ name: "List", trackList: [{ title: "A", subtitle: "B", duration: 1000 }] }));
		}) as unknown as typeof fetch;
		const listing = await readMusicLink(playlist);
		expect(asked).toEqual([`https://open.spotify.com/embed/playlist/${SP_ID}`]);
		expect(listing.tracks).toHaveLength(1);
	});

	test("readMusicLink asks iTunes for an Apple Music song in its storefront", async () => {
		const asked: string[] = [];
		globalThis.fetch = (async (url: string) => {
			asked.push(String(url));
			return Response.json({
				results: [
					{ wrapperType: "track", kind: "song", trackName: "Hit", artistName: "Star", trackTimeMillis: 1000 },
				],
			});
		}) as unknown as typeof fetch;
		const song = parseMusicLink("https://music.apple.com/jp/album/x/1?i=2")!;
		expect((await readMusicLink(song)).tracks[0].title).toBe("Hit");
		expect(asked[0]).toContain("id=2");
		expect(asked[0]).toContain("country=jp");
	});

	test("a failed page is an error, not an empty list", async () => {
		globalThis.fetch = (async () => new Response("gone", { status: 404 })) as unknown as typeof fetch;
		await expect(readMusicLink(playlist)).rejects.toThrow();
	});
});

function hit(title: string, seconds: number, channel = "Someone", url = `https://www.youtube.com/watch?v=${title.length}`) {
	return { url, title, durationInSec: seconds, channel: { name: channel } };
}

describe("matching to YouTube", () => {
	const song: MusicTrack = { title: "Blinding Lights", artists: ["The Weeknd"], durationSec: 200 };

	test("searches by artist and title", () => {
		expect(searchQueryFor(song)).toBe("The Weeknd - Blinding Lights");
		expect(searchQueryFor({ ...song, artists: [] })).toBe("Blinding Lights");
	});

	test("prefers the studio upload to a live take or a cover listed first", () => {
		const live = hit("The Weeknd - Blinding Lights (Live)", 260, "The Weeknd", "live");
		const cover = hit("Blinding Lights cover", 199, "Fan", "cover");
		const topic = hit("Blinding Lights", 201, "The Weeknd - Topic", "topic");
		expect(pickMatch(song, [live, cover, topic])?.url).toBe("topic");
	});

	test("a live song finds the live video", () => {
		const liveSong = { ...song, title: "Blinding Lights (Live)", durationSec: 260 };
		const live = hit("The Weeknd - Blinding Lights (Live)", 261, "The Weeknd", "live");
		expect(pickMatch(liveSong, [live])?.url).toBe("live");
	});

	test("titles in scripts without spaces", () => {
		const jp: MusicTrack = { title: "夜に駆ける", artists: ["YOASOBI"], durationSec: 261 };
		const right = hit("YOASOBI「夜に駆ける」Official Music Video", 263, "Ayase / YOASOBI", "right");
		const other = hit("YOASOBI「アイドル」Official Music Video", 214, "Ayase / YOASOBI", "other");
		expect(pickMatch(jp, [other, right])?.url).toBe("right");
	});

	test("nothing that fits is no match", () => {
		expect(pickMatch(song, [hit("Cooking pasta at home", 900, "Chef")])).toBeNull();
		expect(pickMatch(song, [])).toBeNull();
	});

	test("length counts for more than search order", () => {
		const long = hit("The Weeknd - Blinding Lights", 600, "The Weeknd");
		const right = hit("The Weeknd - Blinding Lights", 200, "The Weeknd");
		expect(scoreCandidate(song, right, 1)).toBeGreaterThan(scoreCandidate(song, long, 0));
	});
});

describe("queueing in order", () => {
	test("readyRun stops at the first song still being searched for", () => {
		expect(readyRun(["a", undefined, "c"], 0)).toEqual({ run: ["a"], next: 1 });
		expect(readyRun(["a", null, "c"], 1)).toEqual({ run: [null, "c"], next: 3 });
	});

	test("insertIndexAfter", () => {
		const queue = [{ url: "x" }, { url: "y" }];
		expect(insertIndexAfter(queue, "x", false)).toBeUndefined();
		expect(insertIndexAfter(queue, "x", true)).toBe(1);
		expect(insertIndexAfter(queue, "gone", true)).toBe(0);
		// The link's own copy is the last one, not one queued earlier by hand
		expect(insertIndexAfter([{ url: "x" }, { url: "y" }, { url: "x" }, { url: "z" }], "x", true)).toBe(3);
	});

	test("linkTitle keeps a playlist title inside its Markdown link", () => {
		expect(linkTitle("x](https://evil.example) [y")).toBe("x\\](https://evil.example) \\[y");
		expect(linkTitle("a_b")).toBe("a\\_b");
	});

	test("limiter runs at most so many at once, in order", async () => {
		const slot = limiter(2);
		let running = 0;
		let most = 0;
		const started: number[] = [];
		await Promise.all(
			[0, 1, 2, 3, 4].map((n) =>
				slot(async () => {
					started.push(n);
					running++;
					most = Math.max(most, running);
					await Bun.sleep(5);
					running--;
				}),
			),
		);
		expect(most).toBe(2);
		expect(started).toEqual([0, 1, 2, 3, 4]);
	});

	test("missedList", () => {
		const songs = Array.from({ length: 7 }, (_, i) => ({ title: `S${i}`, artists: ["A"], durationSec: 0 }));
		expect(missedList(songs, 2)).toEqual({ names: "A - S0, A - S1", more: 5 });
	});

	function video(id: string): YouTubeVideo {
		return { id, url: `https://www.youtube.com/watch?v=${id}`, title: id, durationInSec: 1, channel: { name: "", url: "" }, thumbnails: [] };
	}

	test("matchTracks reports every song by its index, however they finish", async () => {
		const songs = [3, 1, 2].map((wait) => ({ title: String(wait), artists: [], durationSec: wait }));
		const seen: [number, string | undefined][] = [];
		await matchTracks(
			songs,
			(index, found) => seen.push([index, found?.id]),
			undefined,
			3,
			async (song) => {
				await Bun.sleep(song.durationSec * 5);
				return song.title === "1" ? null : video(song.title);
			},
		);
		expect(seen.sort()).toEqual([[0, "3"], [1, undefined], [2, "2"]]);
	});

	function fakePlayer() {
		const queue: { url: string; by?: string }[] = [];
		return {
			isPlaying: true,
			generation: 0,
			queue,
			bulkAddToQueue(urls: string[], _repeating: boolean, at?: number, _prefetch?: number, by?: string) {
				const items = urls.map((url) => (by ? { url, by } : { url }));
				if (at === undefined) queue.push(...items);
				else queue.splice(at, 0, ...items);
			},
		};
	}

	const listing = {
		link: parseMusicLink(`https://open.spotify.com/playlist/${SP_ID}`)!,
		title: "List",
		tracks: ["first", "b", "missing", "d"].map((title, i) => ({ title, artists: ["X"], durationSec: 10 - i })),
	};
	const first = { index: 0, video: video("first") };

	test("queues the rest in the link's order and says what was missed", async () => {
		const player = fakePlayer();
		player.queue.push({ url: "someone-elses" });
		const posted: string[] = [];
		await queueRestOfLink({
			interaction: { followUp: (async (body: { content: string }) => posted.push(body.content)) as never },
			player: player as never,
			listing,
			first,
			next: false,
			language: Language.English,
			match: async (song) => {
				await Bun.sleep(song.durationSec);
				return song.title === "missing" ? null : video(song.title);
			},
		});
		expect(player.queue.map((item) => item.url)).toEqual([
			"someone-elses",
			"https://www.youtube.com/watch?v=b",
			"https://www.youtube.com/watch?v=d",
		]);
		expect(posted).toHaveLength(1);
		expect(posted[0]).toContain("3");
		expect(posted[0]).toContain("X - missing");
	});

	test("play next puts the rest right behind the first song", async () => {
		const player = fakePlayer();
		player.queue.push({ url: first.video.url }, { url: "later" });
		await queueRestOfLink({
			player: player as never,
			listing,
			first,
			next: true,
			language: Language.English,
			match: async (song) => (song.title === "missing" ? null : video(song.title)),
		});
		expect(player.queue.map((item) => item.url.replace("https://www.youtube.com/watch?v=", ""))).toEqual([
			"first",
			"b",
			"d",
			"later",
		]);
	});

	test("stops when the player is stopped meanwhile, even once it plays again", async () => {
		const player = fakePlayer();
		const posted: string[] = [];
		await queueRestOfLink({
			interaction: { followUp: (async (body: { content: string }) => posted.push(body.content)) as never },
			player: player as never,
			listing,
			first,
			next: false,
			language: Language.English,
			match: async (song) => {
				// A /stop, then someone else's /play, before the first match lands
				player.generation++;
				player.queue.length = 0;
				player.queue.push({ url: "new-session" });
				return video(song.title);
			},
		});
		expect(player.queue.map((item) => item.url)).toEqual(["new-session"]);
		expect(posted).toEqual([]);
	});

	test("a queue that ran dry still gets the rest", async () => {
		const player = fakePlayer();
		// The first song was short and has already ended
		player.isPlaying = false;
		const posted: string[] = [];
		await queueRestOfLink({
			interaction: { followUp: (async (body: { content: string }) => posted.push(body.content)) as never },
			player: player as never,
			listing,
			first,
			next: false,
			language: Language.English,
			match: async (song) => video(song.title),
		});
		expect(player.queue).toHaveLength(3);
		expect(posted).toHaveLength(1);
	});

describe("a link's songs under the server's rules", () => {
	const songs = ["banned", "long-by-itself", "missing", "ok", "b", "c", "d"].map((title) => ({
		title,
		artists: ["X"],
		durationSec: title === "long-by-itself" ? 3600 : 100,
	}));
	const rules = (room = Infinity): LinkRules => ({
		...NO_LINK_RULES,
		refuseTrack: (song) => (song.durationSec > 600 ? "long" : null),
		refuseVideo: (hit) => (hit.title === "banned" || hit.title === "c" ? "banned" : null),
		room,
		by: "user-1",
		maxMinutes: 10,
		queueLimit: 3,
	});
	const match = async (song: MusicTrack) => (song.title === "missing" ? null : video(song.title));

	test("firstMatch passes over banned and too long songs, without searching the too long", async () => {
		const searched: string[] = [];
		const result = await firstMatch(songs, rules(), async (song) => {
			searched.push(song.title);
			return match(song);
		});
		expect(result.first?.index).toBe(3);
		expect(result.leftOut).toEqual({ banned: 1, long: 1 });
		expect(result.missed.map((song) => song.title)).toEqual(["missing"]);
		expect(result.refused?.title).toBe("banned");
		expect(searched).not.toContain("long-by-itself");
	});

	test("firstMatch gives up when every song tried is left out", async () => {
		const result = await firstMatch(songs.slice(0, 2), rules(), match);
		expect(result.first).toBeNull();
		expect(result.leftOut).toEqual({ banned: 1, long: 1 });
	});

	test("the rest skips banned songs, keeps to the queue limit and is credited", async () => {
		const player = fakePlayer();
		const posted: string[] = [];
		const listing = {
			link: parseMusicLink(`https://open.spotify.com/playlist/${SP_ID}`)!,
			title: "List",
			tracks: songs.slice(3),
		};
		await queueRestOfLink({
			interaction: { followUp: (async (body: { content: string }) => posted.push(body.content)) as never },
			player: player as never,
			listing,
			first: { index: 0, video: video("ok") },
			next: false,
			language: Language.English,
			rules: rules(2),
			match,
		});
		// Room for 2: the first and "b"; "c" is banned, "d" past the limit
		expect(player.queue).toEqual([{ url: "https://www.youtube.com/watch?v=b", by: "user-1" }]);
		expect(posted).toHaveLength(1);
		expect(posted[0]).toContain("Left out 1 banned song(s)");
		expect(posted[0]).toContain("Left out 1 song(s): you may have 3 waiting at once");
	});
});
});

describe("following short links", () => {
	const SHORT = "https://spotify.link/abc";
	function redirect(to: string) {
		return new Response(null, { status: 302, headers: { location: to } });
	}

	test("isSpotifyHost", () => {
		expect(isSpotifyHost("spotify.app.link")).toBe(true);
		expect(isSpotifyHost("open.spotify.com")).toBe(true);
		expect(isSpotifyHost("evilspotify.com")).toBe(false);
		expect(isSpotifyHost("spotify.com.evil.example")).toBe(false);
	});

	test("follows Spotify's redirects to the real link", async () => {
		const asked: string[] = [];
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			asked.push(String(url));
			expect(init.redirect).toBe("manual");
			return url === SHORT ? redirect("https://spotify.app.link/x") : redirect(`https://open.spotify.com/playlist/${SP_ID}?si=1`);
		}) as unknown as typeof fetch;
		expect((await resolveMusicLink(SHORT))?.id).toBe(SP_ID);
		expect(asked).toEqual([SHORT, "https://spotify.app.link/x"]);
	});

	test("does not follow a redirect off Spotify or off https", async () => {
		for (const away of ["http://169.254.169.254/latest", "https://localhost:8080/", "http://open.spotify.com/x"]) {
			const asked: string[] = [];
			globalThis.fetch = (async (url: string) => {
				asked.push(String(url));
				return redirect(away);
			}) as unknown as typeof fetch;
			expect(await resolveMusicLink(SHORT)).toBeNull();
			expect(asked).toEqual([SHORT]);
		}
	});

	test("gives up after a few redirects", async () => {
		let asked = 0;
		globalThis.fetch = (async () => {
			asked++;
			return redirect(`https://spotify.link/hop${asked}`);
		}) as unknown as typeof fetch;
		expect(await resolveMusicLink(SHORT)).toBeNull();
		expect(asked).toBe(6);
	});

	test("reads the link from a landing page", async () => {
		globalThis.fetch = (async () =>
			new Response(`<a href="https://open.spotify.com/album/${SP_ID}?a=1&amp;b=2">`)) as unknown as typeof fetch;
		expect((await resolveMusicLink(SHORT))?.kind).toBe("album");
	});
});

describe("the Spotify API", () => {
	const saved = { id: process.env.SPOTIFY_CLIENT_ID, secret: process.env.SPOTIFY_CLIENT_SECRET };
	afterEach(() => {
		process.env.SPOTIFY_CLIENT_ID = saved.id ?? "";
		process.env.SPOTIFY_CLIENT_SECRET = saved.secret ?? "";
	});

	test("stops paging after a few pages of rows that are not songs", async () => {
		process.env.SPOTIFY_CLIENT_ID = "id";
		process.env.SPOTIFY_CLIENT_SECRET = "secret";
		let pages = 0;
		globalThis.fetch = (async (url: string) => {
			if (String(url).includes("accounts.spotify.com")) return Response.json({ access_token: "t", expires_in: 3600 });
			if (String(url).includes("/embed/")) return new Response(nextData({ name: "Pods", trackList: [] }));
			pages++;
			const page = { items: [{ track: null }, { track: { type: "episode" } }], next: "https://api.spotify.com/v1/more" };
			return Response.json(pages === 1 ? { name: "Pods", tracks: page } : page);
		}) as unknown as typeof fetch;
		await readMusicLink(parseMusicLink(`https://open.spotify.com/playlist/${SP_ID}`)!).catch(() => null);
		expect(pages).toBe(10);
	});
});
