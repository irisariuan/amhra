import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSongs, knownNames, knownSong, linkedName, ownSongInfo, shownSongInfo, songToLink, useSongInfoFile } from "../lib/songInfo";
import { readRecordings, type Recording, recordingIdIn, type SongInfo, songsToPick, typedQuery } from "../lib/songInfoPlan";
import { linkOf, mostPopular, optionsOf, say, type VideoLinks } from "../lib/songLinkPlan";
import { forgetLinks, linkedVideos, MAX_VIDEOS, saidOf, sayLink, setLink, useSongLinkFile } from "../lib/songLinks";

const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const { linkView, namesSoon } = await import("../lib/server/songLinkRoutes");
const { playerData, playerDataFor } = await import("../lib/server/stream");
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

const id = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
const [A, B, C] = [id(1), id(2), id(3)];
const song = (recording: string, title: string, more: Partial<SongInfo> = {}): SongInfo => ({ recording, title, artist: "Someone", mainArtist: "Someone", artistId: "a", artistNames: [], ...more });
const auto = song(A, "Found by itself");
const video = { id: "aaaaaaaaaaa", title: "Someone - A song", channel: "Someone", durationInSec: 200 };
const url = `https://www.youtube.com/watch?v=${video.id}`;

describe("which song a video is linked to", () => {
	const links = (people: VideoLinks["people"], set?: VideoLinks["set"]): VideoLinks => ({ title: "", songs: { [B]: song(B, "B"), [C]: song(C, "C") }, people, ...(set ? { set } : {}) });

	test("the automatic match, until someone says otherwise", () => {
		expect(linkOf({}, auto)).toEqual({ song: auto, by: "auto" });
		expect(linkOf({}, null)).toEqual({ song: null, by: null });
		expect(linkOf(links({ p: { pick: B, at: 1 } }), auto)).toMatchObject({ song: { title: "B" }, by: "people" });
	});
	test("the most picked is what others get, one's own is what one sees", () => {
		const some = links({ p: { pick: B, at: 1 }, q: { pick: C, at: 2 }, r: { pick: C, at: 3 } });
		expect(linkOf(some, auto)).toMatchObject({ song: { title: "C" }, by: "people" });
		expect(linkOf(some, auto, "p")).toMatchObject({ song: { title: "B" }, by: "you" });
		expect(linkOf(some, auto, "someone else")).toMatchObject({ song: { title: "C" } });
	});
	test("of equally popular ones the first picked", () => {
		expect(linkOf(links({ q: { pick: C, at: 2 }, p: { pick: B, at: 1 } }), auto).song?.title).toBe("B");
	});
	test("a report counts against a song, and hides it from who reported it", () => {
		expect(linkOf(links({ p: { wrong: [A], at: 1 } }), auto)).toEqual({ song: null, by: null });
		const some = links({ p: { pick: B, at: 1 }, q: { pick: B, at: 1 }, r: { wrong: [B], at: 2 } });
		expect(linkOf(some, auto)).toMatchObject({ song: { title: "B" } });
		expect(linkOf(some, auto, "r")).toMatchObject({ song: auto, by: "auto" });
	});
	test("an admin's link counts for all, also none at all", () => {
		const people = { p: { pick: B, at: 1 } };
		expect(linkOf(links(people, { pick: C, at: 2 }), auto, "p")).toMatchObject({ song: { title: "C" }, by: "admin" });
		expect(linkOf(links(people, { pick: null, at: 2 }), auto, "p")).toEqual({ song: null, by: "admin" });
	});
	test("nothing is recommended that more people reported than picked", () => {
		expect(mostPopular(optionsOf(links({ p: { pick: B, at: 1 }, q: { wrong: [B, A], at: 1 } }), auto))).toBeNull();
	});
	test("a pick takes back the report of that song, and a report the pick", () => {
		expect(say({ wrong: [A, B], at: 1 }, { pick: B }, 2)).toEqual({ pick: B, wrong: [A], at: 2 });
		expect(say({ pick: B, at: 1 }, { wrong: B }, 2)).toEqual({ wrong: [B], at: 2 });
		expect(say({ pick: B, at: 1 }, { wrong: A }, 2)).toEqual({ pick: B, wrong: [A], at: 2 });
	});
});

const recording = (rid: string, over: object = {}) => ({ id: rid, title: "Pretender", length: 326_000, "artist-credit": [{ name: "Official髭男dism", artist: { id: "h", name: "Official髭男dism" } }], releases: [{ title: "Traveler", status: "Official", date: "2019-10-09", "release-group": { id: "g", "primary-type": "Album" } }], ...over });
const read = (...all: object[]) => readRecordings({ recordings: all }) as Recording[];

describe("searching", () => {
	test("asks for all the words, in the title and the artist by any of their names", () => {
		expect(typedQuery("Blinding Lights!", "The Weeknd", ["x"])).toBe("recording:(+blinding +lights) AND (artist:(+the +weeknd) OR arid:x)");
		expect(typedQuery('a" OR b:(', "")).toBe("recording:(+a +or +b)");
		expect(typedQuery("", " - ")).toBeNull();
	});
	test("takes the address of a song's page", () => {
		expect(recordingIdIn(` https://musicbrainz.org/recording/${A}?x=1`)).toBe(A);
		expect(recordingIdIn(`https://musicbrainz.org/release/${A}`)).toBeNull();
	});
	test("one of each that look the same: a known one, else the closest in length", () => {
		const found = read(recording(A, { length: 100_000 }), recording(B, { length: 201_000 }), recording(C, { disambiguation: "live" }));
		expect(songsToPick(found, video).map((one) => one.recording)).toEqual([B, C]);
		expect(songsToPick(found, video, [A]).map((one) => one.recording)).toEqual([A, C]);
	});
	test("a live take has its own album, not the studio one's", () => {
		const live = recording(B, { title: "Pretender (Live at Arena)", releases: [{ title: "Arena", status: "Official", "release-group": { id: "l", "primary-type": "Album", "secondary-types": ["Live"] } }] });
		expect(songsToPick(read(recording(A), live), video).map((one) => one.album)).toEqual(["Traveler", "Arena"]);
	});
});

const dir = mkdtempSync(join(tmpdir(), "song-links-"));
const realFetch = globalThis.fetch;
let files = 0;
beforeEach(() => {
	const file = join(dir, `${files}-info.json`);
	const kept = (value: unknown) => ({ at: Date.now(), value });
	writeFileSync(file, JSON.stringify({ reader: 1, songs: { [video.id]: kept(auto) } }));
	useSongInfoFile(file);
	useSongLinkFile(join(dir, `${files++}.json`));
});
afterEach(() => {
	process.env.MUSICBRAINZ = "0";
	globalThis.fetch = realFetch;
});
afterAll(() => {
	useSongInfoFile(join(dir, "none.json"));
	rmSync(dir, { recursive: true, force: true });
});

describe("what is kept", () => {
	test("a pick shows at once to who made it, and to others as the most popular", () => {
		sayLink(video, "p", { pick: song(B, "Mine") });
		sayLink(video, "q", { pick: song(C, "Theirs") });
		sayLink(video, "r", { pick: song(C, "Theirs") });
		expect(shownSongInfo(url)?.title).toBe("Theirs");
		expect(knownNames(url)?.[0]?.track).toBe("Theirs");
		expect(ownSongInfo(url, "p")?.title).toBe("Mine");
		expect(ownSongInfo(url, "q")).toBeUndefined();
		expect(ownSongInfo(url, "nobody")).toBeUndefined();
	});
	test("a report shows the video's own title, and lyrics are found anew", () => {
		const before = linkedName(url);
		sayLink(video, "p", { wrong: A });
		expect(knownSong(video.id)).toBeNull();
		expect(shownSongInfo(url)).toBeNull();
		expect(linkedName(url)).not.toBe(before);
		sayLink(video, "p", null);
		expect(shownSongInfo(url)?.title).toBe("Found by itself");
	});
	test("an admin's link stays through people's, and can be taken back", () => {
		sayLink(video, "p", { pick: song(B, "Mine") });
		setLink(video, song(C, "For all"));
		expect(shownSongInfo(url, "p")?.title).toBe("For all");
		expect(linkedVideos(knownSong)).toMatchObject([{ videoId: video.id, byAdmin: true, picks: 1, reports: 0 }]);
		setLink(video, undefined);
		expect(shownSongInfo(url)?.title).toBe("Mine");
	});
	test("a person's own can be listed and forgotten, and nobody else's goes", () => {
		sayLink(video, "p", { pick: song(B, "Mine") });
		sayLink(video, "q", { wrong: A });
		sayLink({ id: "bbbbbbbbbbb", title: "Other" }, "p", { wrong: A });
		expect(saidOf("p")).toHaveLength(2);
		expect(forgetLinks("p")).toBe(2);
		expect(saidOf("p")).toEqual([]);
		expect(linkedVideos(knownSong).map((one) => one.videoId)).toEqual([video.id]);
	});
	test("nobody can link without end", () => {
		const all = Object.fromEntries(Array.from({ length: MAX_VIDEOS }, (_, n) => [`v${n}`, { title: "", songs: {}, people: { p: { wrong: [A], at: 1 } } }]));
		const file = join(dir, "full.json");
		writeFileSync(file, JSON.stringify(all));
		useSongLinkFile(file);
		expect(sayLink(video, "p", { wrong: A })).toBe(false);
		expect(sayLink({ id: "v1", title: "" }, "p", { wrong: B })).toBe(true);
		expect(sayLink(video, "q", { wrong: A })).toBe(true);
	});
	test("the view tells how many said what, never who", () => {
		sayLink(video, "person-p", { pick: song(B, "Mine") });
		sayLink(video, "person-q", { wrong: A });
		const view = linkView(video, "person-p", false);
		expect(view).toMatchObject({ canLink: true, canSet: false, by: "you", mine: B, song: { title: "Mine" }, options: [{ recording: B, picks: 1, reports: 0, auto: false, recommended: true }, { recording: A, picks: 0, reports: 1, auto: true, recommended: false }] });
		expect(JSON.stringify(view)).not.toContain("person-");
		expect(view.guess).toEqual({ title: "A song", artist: "Someone" });
	});
	test("the window does not wait for a YouTube that hangs", async () => {
		const usual = globalThis.fetch;
		globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
		try {
			const from = Date.now();
			expect(await namesSoon("hanghanghan", 50)).toBeUndefined();
			expect(Date.now() - from).toBeLessThan(1_000);
		} finally {
			globalThis.fetch = usual;
		}
	});
	test("a player is sent to each as they linked its songs", () => {
		sayLink(video, "p", { pick: song(B, "Mine") });
		sayLink(video, "q", { pick: song(C, "Theirs") });
		sayLink(video, "r", { pick: song(C, "Theirs") });
		const data = { song: { link: url }, songInfo: shownSongInfo(url), nextSongInfo: null, helpers: [] } as unknown as Parameters<typeof playerDataFor>[0];
		const seen = (person: string | null) => playerDataFor(data, "g", () => false, person)?.songInfo?.title;
		expect([seen("p"), seen("q"), seen(null)]).toEqual(["Mine", "Theirs", "Theirs"]);
	});
});

describe("asking the database", () => {
	const answer = (how: (url: URL) => Response) => {
		process.env.MUSICBRAINZ = "1";
		const asked: string[] = [];
		globalThis.fetch = (async (input: string) => {
			asked.push(new URL(input).searchParams.get("query")!);
			return how(new URL(input));
		}) as unknown as typeof fetch;
		return asked;
	};
	const usual = (asking: URL) => Response.json(asking.pathname.endsWith("/artist") ? { artists: [{ id: "h" }] } : { recordings: [recording(B)] });

	test("a search is asked once, and its songs can be linked without asking again", async () => {
		const asked = answer(usual);
		const found = await findSongs(video, "pretender", "higedan");
		expect(found).toMatchObject([{ recording: B, album: "Traveler", albumId: "g" }]);
		expect(asked[1]).toContain("arid:h");
		await findSongs(video, "Pretender ", "higedan");
		expect(await songToLink(video, B)).toEqual(found![0]);
		expect(asked).toHaveLength(2);
	});
	test("a cover that is linked is shown as what it was linked to", async () => {
		answer(usual);
		const cover = { ...video, title: "Pretender (cover)" };
		const linked = await songToLink(cover, B);
		sayLink(cover, "p", { pick: linked! });
		expect(shownSongInfo(url)?.title).toBe("Pretender");
	});
	test("whatever the playing video is linked to, its cover and genres are looked for while it plays", async () => {
		const asked: string[] = [];
		process.env.MUSICBRAINZ = "1";
		globalThis.fetch = (async (input: string) => {
			asked.push(String(input));
			return String(input).includes("coverartarchive") ? new Response(null, { status: 307 }) : Response.json({ genres: [{ name: "j-pop", count: 3 }] });
		}) as unknown as typeof fetch;
		const player = { getData: () => ({ song: { link: url } }), upNext: null };
		const client = { player: new Map([["1", player]]), guilds: { cache: new Map() } } as unknown as Parameters<typeof playerData>[0];
		const look = () => playerData(client, { guildId: "1" } as Parameters<typeof playerData>[1])?.songInfo;
		const covered = async (cover: string) => {
			for (let i = 0; i < 100 && look()?.coverId !== cover; i++) await Bun.sleep(20);
			expect(look()).toMatchObject({ coverId: cover, genres: ["j-pop"] });
		};
		const linked = (n: string) => song(n === "one" ? B : C, n, { artistId: n, albumId: n });
		// The first pick is what everyone sees at once
		sayLink(video, "p", { pick: linked("one") });
		await covered("one");
		setLink(video, linked("two"));
		await covered("two");
		setLink(video, undefined);
		await covered("one");
		expect(asked).toHaveLength(4);
	});
	test("tells a song that is not there from no answer", async () => {
		answer(() => Response.json({ recordings: [] }));
		expect(await songToLink(video, C)).toBeNull();
		answer(() => new Response("", { status: 500 }));
		expect(await findSongs(video, "x", "y")).toBeNull();
	});
});
