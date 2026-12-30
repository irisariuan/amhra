import { describe, expect, test } from "bun:test";
import {
	agoToDays,
	artistQuery,
	artistKey,
	artistName,
	channelAffinity,
	choose,
	discoverySeeds,
	freshness,
	genreBonus,
	genreTaste,
	HALF_LIFE_MS,
	likesCovers,
	listenWeight,
	localReason,
	PRIVATE_REASON,
	pickSeeds,
	rankCandidates,
	recentlyHeard,
	scoreTracks,
	seedQuery,
	songTitle,
	type Candidate,
	type ListenEvent,
	type SongFacts,
} from "../lib/voice/radioPlan";
import { readSong } from "../lib/voice/sameSong";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function listen(id: string, channel: string, daysAgo = 0, extra: Partial<ListenEvent> = {}): ListenEvent {
	return { id, title: `${id} song`, channel, at: NOW - daysAgo * DAY, ...extra };
}

function video(id: string, channel: string, extra: Partial<Candidate> = {}): Candidate {
	return {
		id,
		url: `https://www.youtube.com/watch?v=${id}`,
		title: `${id} title`,
		channel,
		durationInSec: 200,
		...extra,
	};
}

const none = { recentIds: new Set<string>(), recentSongs: [], affinity: new Map<string, number>() };

describe("how much a listen counts", () => {
	test("halves every half-life", () => {
		expect(listenWeight(listen("a", "x"), NOW)).toBe(1);
		expect(listenWeight({ ...listen("a", "x"), at: NOW - HALF_LIFE_MS }, NOW)).toBeCloseTo(0.5);
	});

	test("an early skip counts against", () => {
		expect(listenWeight(listen("a", "x", 0, { skipped: true }), NOW)).toBeLessThan(0);
	});

	test("the radio's own picks count less than a person's", () => {
		expect(listenWeight(listen("a", "x", 0, { radio: true }), NOW)).toBe(0.5);
	});

	test("played often beats played once", () => {
		const scores = scoreTracks([listen("a", "x"), listen("b", "y"), listen("b", "y", 1)], NOW);
		expect(scores[0]?.id).toBe("b");
	});
});

describe("seeds", () => {
	test("the song on now first, then one per artist", () => {
		const seeds = pickSeeds(
			[listen("a1", "Band"), listen("a2", "Band"), listen("b", "Singer")],
			NOW,
			4,
			{ id: "now", title: "Now", channel: "Other" },
		);
		expect(seeds.map((s) => s.id)).toEqual(["now", "a1", "b"]);
	});

	test("an artist's VEVO and Topic channels are the same artist", () => {
		const seeds = pickSeeds([listen("a", "BandVEVO"), listen("b", "Band - Topic")], NOW, 4);
		expect(seeds).toHaveLength(1);
	});

	test("skipped songs are never seeds", () => {
		expect(pickSeeds([listen("a", "x", 0, { skipped: true })], NOW, 4)).toEqual([]);
	});

	test("liked artists get a search for their new songs", () => {
		const affinity = channelAffinity([listen("a", "Band"), listen("b", "Band"), listen("c", "Rare", 200)], NOW);
		const seeds = discoverySeeds(affinity, new Map([["band", "BandVEVO"]]), Date.UTC(2026, 5));
		expect(seeds.map((s) => s.title)).toEqual(["Band new song 2026"]);
	});
});

describe("titles", () => {
	test("upload noise comes off", () => {
		expect(songTitle("Artist - Song (Official Music Video) [4K]")).toBe("Artist - Song");
		expect(songTitle("Song | Official Lyric Video")).toBe("Song");
	});

	test("the artist is not repeated in a query", () => {
		expect(seedQuery({ title: "Band - Song (Official Video)", channel: "BandVEVO" })).toBe("Band - Song");
		expect(seedQuery({ title: "Song", channel: "Band - Topic" })).toBe("Song Band");
	});
});

describe("ranking", () => {
	test("no version of the song playing, and all of its artist's other songs", () => {
		const now = { id: "now", title: "Band - Hit (Official Video)", channel: "BandVEVO", score: 1 };
		const titles = ["Band - Hit (Live at Wembley)", "Hit - Band (sped up)", "Band - Hit | Karaoke Version", "Band - Hit Parade", "Band - Other"];
		const found = titles.map((title, n) => video(`v${n}`, "Someone", { title }));
		expect(rankCandidates([now], [found], none).map((r) => r.title)).toEqual(["Band - Hit Parade", "Band - Other"]);
		// With nothing else left to play, a seed may come back, but not what is left out by name
		const again = { ...none, seedsAgain: true };
		expect(rankCandidates([now], [found.slice(0, 3)], again)).toHaveLength(1);
		expect(rankCandidates([now], [found.slice(0, 3)], { ...again, recentSongs: [readSong(now)] })).toEqual([]);
	});

	test("without a mix, the artist is searched for and not the song", () => {
		expect(artistQuery({ title: "[MV] IU _ Palette", channel: "1theK" })).toBe("IU songs");
		expect(artistQuery({ title: "Palette", channel: "IU - Topic" })).toBe("IU songs");
	});

	const seeds = [
		{ id: "s1", title: "Seed one", channel: "A", score: 2 },
		{ id: "s2", title: "Seed two", channel: "B", score: 1 },
	];

	test("found by two seeds beats found by one", () => {
		const ranked = rankCandidates(seeds, [[video("x", "C"), video("both", "C")], [video("both", "C")]], none);
		expect(ranked[0]?.id).toBe("both");
	});

	test("heard lately, too short, too long and compilations are dropped", () => {
		const ranked = rankCandidates(
			seeds,
			[[
				video("recent", "C"),
				video("short", "C", { durationInSec: 30 }),
				video("long", "C", { durationInSec: 3600 }),
				video("mix", "C", { title: "Best of Band full album" }),
				video("ok", "C"),
			]],
			{ ...none, recentIds: new Set(["recent"]) },
		);
		expect(ranked.map((r) => r.id)).toEqual(["ok"]);
	});

	test("a re-upload of a song heard lately is dropped", () => {
		const ranked = rankCandidates(seeds, [[video("dup", "C", { title: "Hit (Official Video)" })]], {
			...none,
			recentSongs: [readSong({ title: "Hit [Lyrics]", channel: "D" })],
		});
		expect(ranked).toEqual([]);
	});

	test("one version of each song, the best ranked", () => {
		const ranked = rankCandidates(
			seeds,
			[[video("v1", "C", { title: "Hit (Audio)" }), video("v2", "C", { title: "Hit (Official Video)" })]],
			none,
		);
		expect(ranked.map((r) => r.id)).toEqual(["v1"]);
	});

	test("liked artists rise, skipped ones sink", () => {
		const affinity = channelAffinity([listen("a", "Liked"), listen("b", "Liked"), listen("c", "Skipped", 0, { skipped: true })], NOW);
		const ranked = rankCandidates(
			seeds,
			[[video("skip", "Skipped"), video("plain", "Plain"), video("like", "Liked")]],
			{ ...none, affinity },
		);
		expect(ranked.map((r) => r.id)).toEqual(["like", "plain", "skip"]);
	});

	test("new songs rise, and songs heard long ago sink", () => {
		const ranked = rankCandidates(
			seeds,
			[[video("old", "C"), video("heard", "C"), video("fresh", "C", { ageDays: 7 })]],
			{ ...none, heardIds: new Set(["heard"]) },
		);
		expect(ranked.map((r) => r.id)).toEqual(["fresh", "old", "heard"]);
	});

	test("says why", () => {
		const discovery = [{ id: "new:band", title: "Band new song 2026", channel: "Band", score: 1 }];
		expect(rankCandidates(seeds, [[video("x", "C")]], none)[0]?.because).toBe("Because you played Seed one");
		expect(rankCandidates(discovery, [[video("x", "C")]], none)[0]?.because).toBe("New from Band");
	});
});

describe("helpers", () => {
	test("upload ages", () => {
		expect(agoToDays("3 weeks ago")).toBe(21);
		expect(agoToDays("1 year ago")).toBe(365);
		expect(agoToDays("5 hours ago")).toBe(0);
		expect(agoToDays(undefined)).toBeUndefined();
		expect(freshness(0)).toBeCloseTo(0.8);
		expect(freshness(400)).toBe(0);
	});

	test("picks among the top few", () => {
		expect(choose(["a", "b", "c", "d"], 0)).toBe("a");
		expect(choose(["a", "b", "c", "d"], 0.99)).toBe("c");
		expect(choose([], 0.5)).toBeNull();
	});

	test("recently heard covers the last few and anything extra", () => {
		const { recentIds } = recentlyHeard([listen("a", "x")], ["queued"]);
		expect([...recentIds]).toEqual(["a", "queued"]);
	});
});

describe("reasons in a server", () => {
	const none = { recentIds: new Set<string>(), recentSongs: [], affinity: new Map<string, number>() };
	const video = (id: string, channel: string): Candidate => ({
		id,
		url: `https://youtu.be/${id}`,
		title: `Song ${id}`,
		channel,
		durationInSec: 200,
	});
	const ranked = rankCandidates(
		[
			{ id: "here", title: "Local Hit", channel: "Local Band", score: 2 },
			{ id: "away", title: "Secret Hit", channel: "Secret Band", score: 1 },
			{ id: "new:localband", title: "Local Band new song 2026", channel: "Local Band", score: 1 },
			{ id: "new:secretband", title: "Secret Band new song 2026", channel: "Secret Band", score: 1 },
		],
		[[video("a", "X")], [video("b", "X")], [video("c", "X")], [video("d", "X")]],
		none,
	);
	const local = { ids: new Set(["here"]), artists: new Set(["localband"]) };
	const reason = (id: string) => localReason(ranked.find((r) => r.id === id)!, local);

	test("a seed played in this server keeps its title", () => {
		expect(reason("a")).toBe("Because you played Local Hit");
		expect(reason("c")).toBe("New from Local Band");
	});

	test("a seed from another server gives the general reason", () => {
		expect(reason("b")).toBe(PRIVATE_REASON);
		expect(reason("d")).toBe(PRIVATE_REASON);
		expect(PRIVATE_REASON).toBe("Based on your listening");
	});
});

describe("with MusicBrainz info", () => {
	const facts = (title: string, artistId: string, genres: string[] = []): { facts: SongFacts } => ({
		facts: { info: { recording: title, title, artist: `${artistId} feat. B`, mainArtist: artistId, artistId, artistNames: [] }, genres },
	});
	const seed = { id: "s", title: "Seed", channel: "A", score: 1 };

	test("an artist is the same on every channel, and a label's artists are not one", () => {
		const events = [
			listen("a", "Label", 0, facts("One", "joji")),
			listen("b", "Joji", 0, facts("Two", "joji")),
			listen("c", "Label", 0, facts("Three", "niki")),
		];
		expect(pickSeeds(events, NOW, 4).map((s) => s.id)).toEqual(["a", "c"]);
		const affinity = channelAffinity(events, NOW);
		const ranked = rankCandidates([seed], [[video("rich", "Label", facts("X", "rich")), video("more", "Other", facts("Y", "joji"))]], { ...none, affinity });
		expect(ranked[0]?.id).toBe("more");
		// Not looked up yet: the channel has to do
		const unknown = rankCandidates([seed], [[video("new", "Label")]], { ...none, affinity })[0]!;
		expect(unknown.score).toBeGreaterThan(1);
	});

	test("a song heard lately is not played again under another title", () => {
		const heard = recentlyHeard([listen("a", "Band", 0, facts("Lemon", "yonezu"))]);
		const again = video("b", "Singer", { title: "レモン 歌ってみた", ...facts("Lemon", "yonezu") });
		expect(rankCandidates([seed], [[again]], { ...none, ...heard })).toEqual([]);
	});

	test("a song found under two titles is picked once", () => {
		const twice = [video("a", "X", facts("Song", "x")), video("b", "Y", facts("Song", "x"))];
		expect(rankCandidates([seed], [twice], none).map((r) => r.id)).toEqual(["a"]);
	});

	test("covers rank lower, unless covers are what is played", () => {
		const found = [[video("cover", "X", { title: "Song (cover)" }), video("own", "Y")]];
		expect(rankCandidates([seed], found, none)[0]?.id).toBe("own");
		expect(rankCandidates([seed], found, { ...none, coversWelcome: true })[0]?.id).toBe("cover");
		expect(likesCovers([listen("a", "X", 0, { title: "Song cover" }), listen("b", "Y")], NOW)).toBe(true);
		expect(likesCovers([listen("b", "Y")], NOW)).toBe(false);
	});

	test("genres that are liked rise, ones that are skipped sink", () => {
		const taste = genreTaste([listen("a", "X", 0, facts("A", "a", ["j-pop"])), listen("b", "Y", 0, { ...facts("B", "b", ["metal"]), skipped: true })], NOW);
		expect(genreBonus(taste, ["j-pop"])).toBeGreaterThan(0);
		expect(genreBonus(taste, ["metal"])).toBeLessThan(0);
		expect(genreBonus(taste, ["jazz"])).toBe(0);
	});

	test("new songs are searched for by name, and only they come of it", () => {
		const affinity = channelAffinity([listen("a", "Band", 0, facts("One", "band")), listen("b", "Band", 0, facts("Two", "band"))], NOW);
		const release = (title: string) => ({ title, artist: "Band", date: "2026-12-01" });
		const seeds = discoverySeeds(affinity, new Map([["mb:band", "Band"]]), NOW, () => [release("One"), release("Fresh")], new Set(["one|band"]));
		expect(seeds.map((s) => s.title)).toEqual(["Fresh"]);
		const ranked = rankCandidates(seeds, [[video("x", "Band", { title: "Band - Other" }), video("y", "Band", { title: "Fresh (Official Video)" })]], none);
		expect(ranked.map((r) => [r.id, r.because])).toEqual([["y", "New from Band"]]);
	});

	test("with nothing new listed, the old search still runs", () => {
		const affinity = channelAffinity([listen("a", "Band", 0, facts("One", "band"))], NOW);
		const names = new Map([["mb:band", "Band"]]);
		const year = new Date(NOW).getFullYear();
		for (const list of [undefined, [], [{ title: "One", artist: "Band", date: "2026-12-01" }]]) {
			expect(discoverySeeds(affinity, names, NOW, () => list, new Set(["one|band"])).map((s) => s.title)).toEqual([`Band new song ${year}`]);
		}
	});

	test("a cover counts for its singer by name, and a guest is not part of the artist's", () => {
		const own = facts("Lemon", "Yonezu");
		const cover = { channel: "Kobasolo", facts: { ...own.facts, info: { ...own.facts.info, altered: true } } };
		expect([artistKey(cover), artistName(cover)]).toEqual(["kobasolo", "Kobasolo"]);
		expect(artistName({ channel: "Label", ...own })).toBe("Yonezu");
	});

	test("a new song is known by any of its artist's names", () => {
		const release = { title: "IRIS OUT", artist: "米津玄師", artistNames: ["Kenshi Yonezu"], date: "2026-12-01" };
		const seed = { id: "new:mb:y", title: "IRIS OUT", channel: "米津玄師", score: 1, release };
		const found = [video("a", "Kenshi Yonezu", { title: "IRIS OUT" }), video("b", "Someone", { title: "IRIS OUT" })];
		expect(rankCandidates([seed], [found], none).map((r) => r.id)).toEqual(["a"]);
	});
});
