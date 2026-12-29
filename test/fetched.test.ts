import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { PassThrough } from "node:stream";
import type { CustomClient } from "../lib/custom";
import { CustomAudioPlayer, type Resource } from "../lib/custom";
import { Language } from "../lib/interaction";
import { SongEditType } from "../lib/server/event";
import { SongEditRequestSchema } from "../lib/server/schema";
import { handleSongInterruption } from "../lib/server/songEdit";
import * as native from "../lib/voice/native";
import { OpusStream } from "../lib/voice/opusStream";
import { answerProcessing, processingText } from "../lib/voice/processing";
import { parseEvent } from "../lib/voice/sidecar";

const ID = "ccccccccccc";
const song = (over: Partial<Resource> = {}) =>
	({
		url: `https://www.youtube.com/watch?v=${ID}`,
		title: ID,
		videoId: ID,
		channel: { name: "", url: "" },
		details: { title: ID, durationInSec: 200, thumbnails: [] },
		segments: null,
		startFrom: 0,
		...over,
	}) as unknown as Resource;

const active = spyOn(native, "nativeVoiceActive");
const play = spyOn(native, "nativePlay");
const seek = spyOn(native, "nativeSeek");
beforeEach(() => {
	active.mockReturnValue(true);
	play.mockImplementation(() => {});
	seek.mockImplementation(() => {});
});
afterEach(() => {
	for (const spy of [active, play, seek]) spy.mockReset();
});

function playing(guild: string, ms: number | null, over?: Partial<Resource>) {
	const player = new CustomAudioPlayer(guild);
	player.playResource(song(over));
	player.nativePlayback!.fetched = { trackId: ID, ms };
	return player;
}

test("a sidecar from before it told how much is fetched holds nothing back", () => {
	const report = { type: "position", guildId: "1", queueId: "1", trackId: ID, positionMs: 5 };
	expect(parseEvent(report)).toMatchObject({ fetchedMs: null });
	expect(parseEvent({ ...report, fetchedMs: 80_000 })).toMatchObject({ fetchedMs: 80_000 });
});

test("only what is fetched can be jumped to, and more as it comes", () => {
	const player = playing("fetched-1", 80_000);
	expect(player.getData().fetchedMs).toBe(80_000);
	expect([player.canReach(79), player.canReach(80), player.canReach(150)]).toEqual([true, false, false]);
	player.nativePlayback!.fetched!.ms = 160_000;
	expect(player.canReach(150)).toBe(true);
	player.nativePlayback!.fetched!.ms = null;
	expect(player.canReach(199)).toBe(true);
	// A report about another song says nothing about this one
	player.nativePlayback!.fetched = { trackId: "ddddddddddd", ms: 1000 };
	expect(player.getData().fetchedMs).toBeNull();
});

test("the dashboard is refused a place not fetched yet", async () => {
	const player = playing("123", 80_000);
	const client = { player: new Map([["123", player]]) } as unknown as CustomClient;
	const to = (sec: number) =>
		handleSongInterruption(client, SongEditRequestSchema.parse({ action: SongEditType.SetTime, guildId: "123", detail: { sec } }));
	expect(await to(120)).toEqual({ status: 409, error: "processing" });
	expect(seek).not.toHaveBeenCalled();
	expect(await to(60)).toBe(200);
	expect(seek).toHaveBeenCalledTimes(1);
});

test("a non-music part is skipped into what is not fetched only by itself", async () => {
	const segments = [{ segment: [0, 90] }] as unknown as Resource["segments"];
	const player = playing("fetched-2", 80_000, { segments });
	expect(await player.skipCurrentSegment({ asked: true })).toMatchObject({ success: false, processing: true });
	expect(seek).not.toHaveBeenCalled();
	expect(await player.skipCurrentSegment()).toMatchObject({ success: true });
	player.clearSongTimeouts();
});

test("the answer in Discord follows along until the place is ready", async () => {
	const player = playing("fetched-3", 0);
	const said: string[] = [];
	const say = async (text: string) => void said.push(text);
	await answerProcessing(player, 150, Language.English, say, say, 5);
	player.nativePlayback!.fetched!.ms = 80_000;
	await Bun.sleep(30);
	player.nativePlayback!.fetched!.ms = 160_000;
	await Bun.sleep(30);
	player.nativePlayback!.fetched!.ms = 170_000;
	await Bun.sleep(30);
	expect(said).toHaveLength(3);
	expect(said[0]).toBe("⏳ This part is still being processed");
	expect(said[1]).toContain("before `1:20`");
	expect(said[2]).toContain("`2:30` is ready");
	expect(said[2]).toContain("/relocate 150");
});

test("it is said in every language", () => {
	const player = playing("fetched-4", 80_000);
	for (const language of [Language.English, Language.Japanese, Language.Korean, Language.TraditionalChinese]) {
		const text = processingText(player, language);
		expect(text).toContain("1:20");
		expect(text).not.toMatch(/seek_|\{/i);
	}
});

test("without the sidecar, what was read of the song counts", async () => {
	const source = new PassThrough({ objectMode: true });
	const stream = new OpusStream(source, { aheadWindow: 10 });
	// More than it keeps in memory: the rest is still in the cache file
	for (let i = 0; i < 50; i++) source.write(Buffer.from([0xfc, i]));
	await Bun.sleep(5);
	expect(stream.fetchedMs).toBe(1000);
	source.end();
	await Bun.sleep(5);
	expect(stream.fetchedMs).toBeNull();
	stream.destroy();
});
