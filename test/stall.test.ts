import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { CustomAudioPlayer, type Resource } from "../lib/custom";
import { Language } from "../lib/interaction";
import { lookAt, playerChanged } from "../lib/server/live";
import * as core from "../lib/voice/core";
import { LoadDropped } from "../lib/voice/loading";
import * as native from "../lib/voice/native";
import * as nativeFetch from "../lib/voice/nativeFetch";
import {
	DEAD_DOWNLOAD_MS,
	MAX_TRIES,
	planStall,
	SLOW_DOWNLOAD_MS,
	StallWatch,
	stageOf,
	UNKNOWN_DOWNLOAD_MS,
} from "../lib/voice/stallPlan";
import { followLoading, loadingText, sweepPlayback } from "../lib/voice/stallWatch";

const link = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const song = (id: string) =>
	({
		url: link(id),
		title: id,
		videoId: id,
		channel: { name: "", url: "" },
		details: { title: id, durationInSec: 200, thumbnails: [] },
		segments: null,
		startFrom: 0,
	}) as unknown as Resource;

describe("StallWatch", () => {
	test("the same place twice in a row is a stall, from the first of the two", () => {
		const watch = new StallWatch();
		expect(watch.report(1000, 1000, false)).toBeNull();
		expect(watch.report(2000, 2000, false)).toBeNull();
		expect(watch.report(2000, 3000, false)).toBe("stalled");
		expect(watch.since).toBe(2000);
		expect(watch.report(2000, 4000, false)).toBeNull();
		expect(watch.report(2600, 5000, false)).toBe("moving");
		expect(watch.since).toBeNull();
	});

	test("the first report after running dry does not end the stall", () => {
		const watch = new StallWatch();
		watch.report(1000, 1000, false);
		expect(watch.starved(1500)).toBe(true);
		expect(watch.starved(1600)).toBe(false);
		expect(watch.report(1500, 2000, false)).toBeNull();
		expect(watch.since).toBe(1500);
		expect(watch.report(1900, 3000, false)).toBe("moving");
	});

	test("paused or at speed zero is no stall", () => {
		const watch = new StallWatch();
		for (const at of [1000, 2000, 3000]) expect(watch.report(500, at, true)).toBeNull();
		expect(watch.since).toBeNull();
	});

	test("tries count until the song gets past where it stuck", () => {
		const watch = new StallWatch();
		watch.starved(0);
		watch.retried(5000, 10);
		watch.report(5000, 1000, false);
		watch.report(5000, 2000, false);
		expect(watch.tries).toBe(1);
		watch.report(6000, 3000, false);
		expect(watch.tries).toBe(0);
	});
});

describe("planStall", () => {
	const at = (tries: number, triedAt = 0) => ({ since: 0, triedAt, tries });
	test("a dead download is started again soon, then left", () => {
		expect(planStall(at(0), false, DEAD_DOWNLOAD_MS - 1)).toBe("wait");
		expect(planStall(at(0), false, DEAD_DOWNLOAD_MS)).toBe("retry");
		expect(planStall(at(1, 5000), false, 5000 + DEAD_DOWNLOAD_MS - 1)).toBe("wait");
		expect(planStall(at(MAX_TRIES, 5000), false, 5000 + DEAD_DOWNLOAD_MS)).toBe("leave");
	});
	test("one still going is waited for, but not for ever", () => {
		expect(planStall(at(0), true, SLOW_DOWNLOAD_MS - 1)).toBe("wait");
		expect(planStall(at(0), true, SLOW_DOWNLOAD_MS)).toBe("leave");
	});
	test("one that cannot be told gets longer before it is started again", () => {
		expect(planStall(at(0), null, UNKNOWN_DOWNLOAD_MS - 1)).toBe("wait");
		expect(planStall(at(0), null, UNKNOWN_DOWNLOAD_MS)).toBe("retry");
	});
});

test("stageOf reads the fetcher's lines", () => {
	expect(stageOf("progress 5% (1/20)")).toBe("downloading");
	expect(stageOf("web page: YouTube asks to wait 4.0 s")).toBe("held");
	expect(stageOf("web page: opening the video's page")).toBe("otherWay");
	expect(stageOf("yt-dlp: trying it instead")).toBe("otherWay");
	expect(stageOf("something else")).toBeNull();
});

test("every stage has words in every language", () => {
	for (const language of [Language.English, Language.Japanese, Language.Korean, Language.TraditionalChinese]) {
		for (const stage of ["asking", "held", "otherWay", "browser", "downloading"] as const) {
			const text = loadingText({ url: link("a"), title: "Song", since: 0, stage }, language, "…");
			expect(text).toContain("Song");
			expect(text).not.toMatch(/loading_|\{/i);
		}
	}
});

test("a lane standing still is no news to the dashboard by itself", () => {
	const lane = (stalled: boolean) => ({ queues: [{ speed: 1, stalled, playing: { positionMs: 5000 } }] });
	expect(playerChanged(lookAt(lane(true), 0), lookAt(lane(true), 5000))).toBe(false);
	expect(playerChanged(lookAt(lane(false), 0), lookAt(lane(false), 5000))).toBe(true);
});

describe("a song being loaded", () => {
	let finish: (resource: Resource | null) => void;
	const create = spyOn(core, "createResource");
	beforeEach(() => {
		create.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
	});
	afterEach(() => create.mockReset());

	test("makes the queue busy, and shows after a moment", async () => {
		const player = new CustomAudioPlayer("load-1");
		const loading = player.load({ url: link("aaaaaaaaaaa"), title: "A" });
		expect(player.busy).toBe(true);
		expect(player.isPlaying).toBe(false);
		expect(player.shownLoading()).toBeNull();
		expect(player.shownLoading(Date.now() + 1000)).toMatchObject({ title: "A" });
		finish(song("aaaaaaaaaaa"));
		expect((await loading)?.title).toBe("aaaaaaaaaaa");
		expect(player.busy).toBe(false);
	});

	test("skipped: it is dropped, and the next one is due", async () => {
		const player = new CustomAudioPlayer("load-2");
		const loading = player.load({ url: link("aaaaaaaaaaa") });
		player.queue.push({ url: link("bbbbbbbbbbb"), repeating: false });
		expect(player.stop()).toBe(true);
		expect(player.busy).toBe(false);
		expect(player.isDue(Date.now() + 1)).toBe(true);
		finish(song("aaaaaaaaaaa"));
		expect(loading).rejects.toBeInstanceOf(LoadDropped);
	});

	test("stopped: it does not start afterwards", async () => {
		const player = new CustomAudioPlayer("load-3");
		const loading = player.load({ url: link("aaaaaaaaaaa") });
		expect(player.cleanStop()).toBe(true);
		finish(song("aaaaaaaaaaa"));
		expect(loading).rejects.toMatchObject({ queued: false });
		expect(player.wait).toBeNull();
	});

	test("another song that starts first puts it back at the head of the queue", async () => {
		const player = new CustomAudioPlayer("load-4");
		const loading = player.load({ url: link("aaaaaaaaaaa"), by: "ann" });
		player.playResource(song("bbbbbbbbbbb"));
		finish(song("aaaaaaaaaaa"));
		expect(loading).rejects.toMatchObject({ queued: true });
		expect(player.nowPlaying?.videoId).toBe("bbbbbbbbbbb");
		expect(player.queue[0]).toMatchObject({ url: link("aaaaaaaaaaa"), by: "ann" });
	});

	test("one that fails lets a song added meanwhile play", async () => {
		const player = new CustomAudioPlayer("load-5");
		const loading = player.load({ url: link("aaaaaaaaaaa") });
		player.addToQueue(link("bbbbbbbbbbb"), false, undefined, false);
		finish(null);
		expect(await loading).toBeNull();
		expect(player.isDue(Date.now() + 1)).toBe(true);
	});

	test("dropped, whoever waits hears so before its download ends", async () => {
		const player = new CustomAudioPlayer("load-6");
		const loading = player.load({ url: link("aaaaaaaaaaa") });
		player.stop();
		expect(loading).rejects.toBeInstanceOf(LoadDropped);
		await loading.catch(() => {});
	});

	test("an answer follows its own song only", async () => {
		const player = new CustomAudioPlayer("load-7");
		const edits: string[] = [];
		void player.load({ url: link("aaaaaaaaaaa"), title: "A" }).catch(() => {});
		const done = followLoading(player, Language.English, async (text) => void edits.push(text));
		player.stop();
		void player.load({ url: link("bbbbbbbbbbb"), title: "B" });
		player.loading!.since -= 10_000;
		await Bun.sleep(600);
		await done();
		expect(edits).toEqual([]);
	});

	test("the song before it is not what a ban or a late verdict stops", () => {
		const player = new CustomAudioPlayer("load-8");
		player.playResource(song("aaaaaaaaaaa"));
		expect(player.heardNow?.videoId).toBe("aaaaaaaaaaa");
		void player.load({ url: link("bbbbbbbbbbb") });
		expect(player.heardNow).toBeNull();
		expect(player.currentSegment()).toBeNull();
	});

	test("a radio pick put back stays the radio's", () => {
		const player = new CustomAudioPlayer("load-9");
		const fromRadio = { url: link("aaaaaaaaaaa"), title: "A", repeating: false };
		void player.load({ ...fromRadio, fromRadio }).catch(() => {});
		player.playResource(song("bbbbbbbbbbb"));
		expect(player.queue).toEqual([]);
		expect(player.radioQueue).toEqual([fromRadio]);
	});

	test("the rest of a song cut in on is known as such", async () => {
		const player = new CustomAudioPlayer("load-10");
		const loading = player.load({ url: link("aaaaaaaaaaa"), resumed: true });
		finish(song("aaaaaaaaaaa"));
		expect((await loading)?.resumed).toBe(true);
	});

	/** Play on through a queue whose songs all fail, as the sweep does. */
	async function playThrough(player: CustomAudioPlayer) {
		create.mockRejectedValue(new Error("offline"));
		let tries = 0;
		do {
			player.wait = null;
			await core.playNext(player);
			tries++;
		} while (player.wait && tries < 50);
		return tries;
	}

	test("several failures in a row stop the queue and keep the rest", async () => {
		const player = new CustomAudioPlayer("load-11");
		for (let i = 0; i < 20; i++) player.queue.push({ url: link(`song${String(i).padStart(7, "0")}`), repeating: false });
		expect(await playThrough(player)).toBe(3);
		expect(player.queue).toHaveLength(17);
		expect(player.busy).toBe(false);
	});

	test("a failed song on repeat does not come straight back", async () => {
		const player = new CustomAudioPlayer("load-12");
		player.queue.push({ url: link("aaaaaaaaaaa"), repeating: true });
		expect(await playThrough(player)).toBe(1);
		expect(player.queue).toHaveLength(1);
	});
});

describe("a stalled song with the sidecar", () => {
	const play = spyOn(native, "nativePlay");
	const skip = spyOn(native, "nativeSkip");
	const ready = spyOn(nativeFetch, "nativeFetchReady");
	const spies = [play, skip, ready];
	beforeEach(() => {
		play.mockImplementation(() => {});
		skip.mockImplementation(() => {});
		ready.mockResolvedValue(null);
	});
	afterEach(() => {
		for (const spy of spies) spy.mockReset();
	});
	function stalled(guild: string) {
		const player = new CustomAudioPlayer(guild);
		player.playResource(song("ccccccccccc"));
		play.mockClear();
		player.reportPosition(42_000);
		player.reportPosition(42_000);
		return player;
	}

	test("its clock stands still, here and on the dashboard", () => {
		const player = stalled("stall-1");
		player.stall.since = Date.now() - 5000;
		expect(player.getCurrentSongPosition()).toBe(42_000);
		const data = player.getData();
		expect(data.stalled).toEqual({ since: player.stall.since });
		expect(data.song?.startFrom).toBe(42_000);
		expect(data.queues[0]).toMatchObject({ stalled: true, playing: { positionMs: 42_000 } });
		player.reportPosition(43_000);
		expect(player.getData().stalled).toBeNull();
	});

	test("is started again from there, and left once that did not help", async () => {
		const player = stalled("stall-2");
		player.stall.since = Date.now() - DEAD_DOWNLOAD_MS;
		sweepPlayback([player]);
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(play).toHaveBeenCalledWith("stall-2", "1", "ccccccccccc", 42_000, false);
		expect(player.stall).toMatchObject({ tries: 1, recovering: false });
		player.stall.tries = MAX_TRIES;
		sweepPlayback([player], Date.now() + DEAD_DOWNLOAD_MS);
		sweepPlayback([player], Date.now() + DEAD_DOWNLOAD_MS + 1000);
		expect(skip).toHaveBeenCalledTimes(1);
		expect(player.skipping).toBe(false);
	});

	test("one that started without any audio is got again, then left", async () => {
		const player = new CustomAudioPlayer("stall-5");
		player.playResource(song("eeeeeeeeeee"));
		play.mockClear();
		// The sidecar waits for its file, and says so about once a second
		const report = () => {
			player.nativePlayback.fetched = { trackId: "eeeeeeeeeee", ms: 0 };
			player.reportPosition(0);
		};
		const gone = async () => {
			report();
			report();
			sweepPlayback([player], Date.now() + DEAD_DOWNLOAD_MS);
			await new Promise((resolve) => setTimeout(resolve, 5));
		};
		await gone();
		expect(play).toHaveBeenCalledWith("stall-5", "1", "eeeeeeeeeee", 0, false);
		ready.mockRejectedValue(new Error("refused"));
		await gone();
		expect(play).toHaveBeenCalledTimes(1);
		expect(skip).not.toHaveBeenCalled();
		await gone();
		expect(skip).toHaveBeenCalledTimes(1);
	});

	test("a livestream goes on from what is on air, streamed rather than fetched", async () => {
		const player = new CustomAudioPlayer("stall-live");
		const live = song("ddddddddddd");
		live.details = { ...live.details, durationInSec: 0, live: true };
		player.playResource(live);
		expect(play).toHaveBeenLastCalledWith("stall-live", "1", "ddddddddddd", 0, true);
		player.reportPosition(42_000);
		player.reportPosition(42_000);
		player.playAgainFromHere();
		expect(play).toHaveBeenLastCalledWith("stall-live", "1", "ddddddddddd", 0, true);
		expect(native.streamTrack("ddddddddddd", true)).toBe(true);
	});

	test("ended while it waited for its download, it was cut off, unless near its end or skipped", () => {
		const player = stalled("stall-4");
		expect(player.cutOff()).toBe(true);
		player.stop();
		expect(player.cutOff()).toBe(false);
		player.skipping = false;
		player.reportPosition(198_000);
		player.reportPosition(198_000);
		expect(player.cutOff()).toBe(false);
	});

	test("paused, it is left alone", () => {
		const player = stalled("stall-3");
		player.pause();
		player.reportPosition(42_000);
		expect(player.stall.since).toBeNull();
		sweepPlayback([player], Date.now() + SLOW_DOWNLOAD_MS);
		expect(play).not.toHaveBeenCalled();
	});
});
