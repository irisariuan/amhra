import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomAudioPlayer, type CustomClient } from "../lib/custom";
import { useGuildSettingFile } from "../lib/guildSetting";
import { SongEditType } from "../lib/server/event";
import { handleSongInterruption } from "../lib/server/songEdit";
import * as listenHistory from "../lib/voice/listenHistory";
import { chooseSeveral } from "../lib/voice/radioPlan";
import { RADIO_AHEAD, topUpRadio } from "../lib/voice/suggest";
import * as youtube from "../lib/youtube";

/** The radio's songs wait apart from the queue, and play only once it is empty. */

const dir = mkdtempSync(join(tmpdir(), "amhra-radio-"));
const link = (n: number) => `https://www.youtube.com/watch?v=${String(n).padStart(11, "0")}`;
const listeners = spyOn(listenHistory, "listenersOf");
const history = spyOn(listenHistory, "historyFor");
const mix = spyOn(youtube, "getYouTubeMix");
const search = spyOn(youtube, "searchYouTube");

beforeAll(() => {
	useGuildSettingFile(join(dir, "guilds.json"));
	listeners.mockReturnValue(["ann"]);
	history.mockReturnValue([{ id: "seedseedsee", title: "Seed", channel: "Band", at: Date.now() }]);
	search.mockResolvedValue([]);
	mix.mockImplementation((async () =>
		Array.from({ length: 12 }, (_, n) => ({
			id: String(n).padStart(11, "0"),
			url: link(n),
			title: `Song number ${"abcdefghijkl"[n]}`,
			channel: { name: `Artist ${n}`, url: "" },
			durationInSec: 200,
			thumbnails: [],
		}))) as never);
});
afterEach(() => listeners.mockReturnValue(["ann"]));
afterAll(() => {
	for (const spy of [listeners, history, search, mix]) spy.mockRestore();
	rmSync(dir, { recursive: true, force: true });
});

function radioPlayer() {
	const player = new CustomAudioPlayer("radio-guild");
	player.customSetting.autoSuggest = true;
	return player;
}
const pick = (n: number) => ({ url: link(n), repeating: false, title: `Pick ${n}` });

describe("the radio's own list", () => {
	test("is filled apart from the queue, with different songs", async () => {
		const player = radioPlayer();
		expect(await topUpRadio(player)).toBe(true);
		expect(player.queue).toEqual([]);
		expect(player.radioQueue).toHaveLength(RADIO_AHEAD);
		expect(new Set(player.radioQueue.map(({ url }) => url)).size).toBe(RADIO_AHEAD);
		expect(player.getData().radioQueue).toHaveLength(RADIO_AHEAD);
	});

	test("plays only once the queue is empty", () => {
		const player = radioPlayer();
		player.radioQueue = [pick(1), pick(2)];
		player.addToQueue(link(3), false, undefined, false);
		player.addToQueue(link(4), false, undefined, false);
		expect([1, 2, 3, 4, 5].map(() => player.getNextQueueItem())).toEqual([link(3), link(4), link(1), link(2), null]);
	});

	test("a song someone adds goes before it, and leaves it if it was there", () => {
		const player = radioPlayer();
		player.radioQueue = [pick(1), pick(2)];
		player.addToQueue(link(2), false, undefined, false, "ann");
		expect(player.upNext).toMatchObject({ url: link(2), by: "ann" });
		expect(player.radioQueue.map(({ url }) => url)).toEqual([link(1)]);
	});

	test("nothing from it plays, or is shown, with the radio off", () => {
		const player = radioPlayer();
		player.radioQueue = [pick(1)];
		player.customSetting.autoSuggest = false;
		expect(player.upNext).toBeUndefined();
		expect(player.shiftQueue()).toBeNull();
		expect(player.getData().radioQueue).toEqual([]);
	});

	test("nothing from it plays to an empty channel", async () => {
		const player = radioPlayer();
		player.radioQueue = [pick(1)];
		listeners.mockReturnValue([]);
		expect(player.upNext).toBeUndefined();
		expect(await topUpRadio(player)).toBe(false);
	});

	test("a search still running when the player is stopped adds nothing", async () => {
		const player = radioPlayer();
		const topping = topUpRadio(player);
		player.reset();
		player.customSetting.autoSuggest = true;
		await topping;
		expect(player.radioQueue).toEqual([]);
		expect(await topUpRadio(player)).toBe(true);
	});

	test("a song taken off it from the dashboard is replaced, and not by itself", async () => {
		const player = radioPlayer();
		await topUpRadio(player);
		const gone = player.radioQueue[1].url;
		const client = { player: new Map([[player.guildId, player]]) } as unknown as CustomClient;
		const ask = () =>
			handleSongInterruption(client, { action: SongEditType.RemoveRadioSong, guildId: player.guildId, detail: { url: gone } } as never);
		expect(await ask()).toBe(200);
		expect(await ask()).toBe(404);
		await Bun.sleep(5);
		expect(player.radioQueue).toHaveLength(RADIO_AHEAD);
		expect(player.radioQueue.map(({ url }) => url)).not.toContain(gone);
	});
});

describe("other versions of a song", () => {
	const found = (...titles: string[]) =>
		titles.map((title, n) => ({ id: `version${String(n).padStart(4, "0")}`, url: `https://www.youtube.com/watch?v=version${String(n).padStart(4, "0")}`, title, channel: { name: "Someone", url: "" }, durationInSec: 200, thumbnails: [] }));

	test("of one in the queue are not picked", async () => {
		const player = radioPlayer();
		player.queue = [{ url: link(50), repeating: false, title: "Band - Hit (Official Video)" }];
		mix.mockResolvedValueOnce(found("Band - Hit (Live)", "Band - Hit (Cover)", "Band - Other"));
		await topUpRadio(player);
		expect(player.radioQueue.map(({ title }) => title)).toEqual(["Band - Other"]);
	});

	test("leave the radio's list when someone queues one, which stays queued", async () => {
		const player = radioPlayer();
		player.radioQueue = [{ ...pick(1), title: "Band - Hit" }, { ...pick(2), title: "Band - Other" }];
		player.queue = [{ url: link(50), repeating: false, title: "Band - Hit (Live at Wembley)" }];
		mix.mockResolvedValueOnce([]);
		await topUpRadio(player);
		expect(player.radioQueue.map(({ title }) => title)).toEqual(["Band - Other"]);
		expect(player.queue).toHaveLength(1);
	});

	test("with everything heard lately, the radio still has a song", async () => {
		const songs = found("Band - One", "Band - Two", "Band - Three", "Band - Four", "Band - Five", "Band - Six", "Band - Seven");
		history.mockReturnValue(songs.map(({ id, title }, n) => ({ id, title, channel: "Band", at: Date.now() - (songs.length - n) * 1000 })));
		mix.mockResolvedValue(songs);
		const player = radioPlayer();
		player.history = songs.map(({ url }) => url);
		expect(await topUpRadio(player)).toBe(true);
		// Not one of the last five
		expect(player.radioQueue.map(({ title }) => title).sort()).toEqual(["Band - One", "Band - Two"]);
	});
});

describe("a gap between two of the radio's songs", () => {
	const waiting = () => {
		const player = radioPlayer();
		player.radioQueue = [pick(1)];
		player.wait = { from: Date.now(), after: "song" };
		return player;
	};
	const edit = (player: CustomAudioPlayer, action: SongEditType, detail: object) =>
		handleSongInterruption(
			{ player: new Map([[player.guildId, player]]) } as unknown as CustomClient,
			{ action, guildId: player.guildId, detail } as never,
		);

	test("is part of the session: someone's /play does not start a new one", () => {
		const player = waiting();
		player.startedBy("ann");
		expect((player as unknown as { startedFor: string | null }).startedFor).toBeNull();
	});

	test("ends when the radio is turned off", async () => {
		const player = waiting();
		expect(await edit(player, SongEditType.AutoSuggest, { autoSuggest: false })).toBe(200);
		expect(player.wait).toBeNull();
	});

	test("ends when its last song is removed, unless another is found", async () => {
		const found = waiting();
		await edit(found, SongEditType.RemoveRadioSong, { url: link(1) });
		await Bun.sleep(5);
		expect(found.wait).not.toBeNull();
		const none = waiting();
		history.mockReturnValueOnce([]);
		await edit(none, SongEditType.RemoveRadioSong, { url: link(1) });
		await Bun.sleep(5);
		expect(none.wait).toBeNull();
	});
});

test("chooseSeveral picks no song twice and stops when there are no more", () => {
	expect(chooseSeveral(["a", "b", "c", "d"], 3, () => 0.99)).toEqual(["c", "d", "b"]);
	expect(chooseSeveral(["a"], 3, () => 0)).toEqual(["a"]);
});
