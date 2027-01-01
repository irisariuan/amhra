import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Collection } from "discord.js";
import removeCommand from "../commands/slash/remove";
import skipCommand from "../commands/slash/skip";
import { CustomAudioPlayer, type CustomClient, type QueueItem, type Resource } from "../lib/custom";
import { helperPlayers } from "../lib/fleet/players";
import { withVoiceScope } from "../lib/fleet/scope";
import { useGuildSettingFile } from "../lib/guildSetting";
import { Language } from "../lib/interaction";
import { languageText } from "../lib/language";
import { SongEditType } from "../lib/server/event";
import { SongEditRequestSchema } from "../lib/server/schema";
import { handleSongInterruption } from "../lib/server/songEdit";
import * as core from "../lib/voice/core";
import { LoadDropped } from "../lib/voice/loading";
import { queueOnTrack } from "../lib/voice/mix";
import * as native from "../lib/voice/native";
import { mergeQueue } from "../lib/voice/queueMerge";
import { dropExtraQueues } from "../lib/voice/queues";
import { noteSeen, placeNow, SEEN_MS } from "../lib/voice/seenList";
import * as suggest from "../lib/voice/suggest";
import * as youtube from "../lib/youtube";

/** Several people using one player at the same moment. */

const dir = mkdtempSync(join(tmpdir(), "amhra-at-once-"));
useGuildSettingFile(join(dir, "guilds.json"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const id = (letter: string) => letter.repeat(11);
const link = (letter: string) => `https://www.youtube.com/watch?v=${id(letter)}`;
const item = (letter: string, more: Partial<QueueItem> = {}): QueueItem => ({ url: link(letter), repeating: false, ...more });
const song = (letter: string) =>
	({
		url: link(letter),
		title: letter,
		videoId: id(letter),
		channel: { name: "", url: "" },
		details: { title: letter, durationInSec: 200, thumbnails: [] },
		segments: null,
		startFrom: 0,
	}) as unknown as Resource;
const letters = (queue: readonly { url: string }[]) => queue.map(({ url }) => url.at(-1)).join("");

let nextGuild = 0;
function playing(letter: string | null, queue = "") {
	const guildId = `at-once-${nextGuild++}`;
	const player = new CustomAudioPlayer(guildId);
	if (letter) {
		player.nowPlaying = song(letter);
		player.isPlaying = true;
	}
	player.queue = [...queue].map((one) => item(one));
	const client = {
		player: new Map([[guildId, player]]),
		cache: { getUrl: () => undefined },
		guilds: { cache: new Map() },
	} as unknown as CustomClient;
	const edit = (action: SongEditType, detail?: object) =>
		handleSongInterruption(client, SongEditRequestSchema.parse({ action, guildId, ...(detail ? { detail } : {}) }));
	return { player, client, guildId, edit };
}

const skips = spyOn(native, "nativeSkip");
// With no connection a stop would start the sidecar, which is not there
const stops = spyOn(native, "nativeStop").mockImplementation(() => {});
const create = spyOn(core, "createResource");
beforeEach(() => {
	skips.mockReset();
	create.mockReset();
	create.mockResolvedValue(null);
});
afterAll(() => {
	skips.mockRestore();
	stops.mockRestore();
	create.mockRestore();
});

describe("mergeQueue", () => {
	const merge = (before: string, sent: string, now: string, keepNew = true) =>
		letters(mergeQueue([...before].map(link), [...sent].map((one) => item(one)), [...now].map((one) => item(one)), keepNew));

	test("with nothing changed meanwhile, it is what was sent", () => {
		expect(merge("abc", "cab", "abc")).toBe("cab");
		expect(merge("aab", "baa", "aab")).toBe("baa");
	});
	test("a song added meanwhile stays, last", () => {
		expect(merge("abc", "cab", "abcd")).toBe("cabd");
	});
	test("one put first meanwhile stays first, and one in between after its neighbour", () => {
		expect(merge("abc", "cab", "dabc")).toBe("dcab");
		expect(merge("abc", "cab", "adbc")).toBe("cadb");
	});
	test("a song started or taken out meanwhile does not come back", () => {
		expect(merge("abc", "cab", "bc")).toBe("cb");
		expect(merge("aab", "baa", "ab")).toBe("ba");
		expect(merge("a", "a", "")).toBe("");
	});
	test("two people's orders and removals both hold", () => {
		expect(merge("abcd", "dabc", "acde")).toBe("dace");
		expect(merge("abcd", "abd", "bacd")).toBe("abd");
	});
	test("a song sent that was not in the queue is added only where that is allowed", () => {
		expect(merge("ab", "acb", "ab")).toBe("acb");
		expect(merge("ab", "acb", "ab", false)).toBe("ab");
	});
	test("the bot's own notes on a song are kept, not what was sent", () => {
		const mine = item("a", { by: "u1" });
		expect(mergeQueue([link("a")], [item("a")], [mine], true)[0]).toBe(mine);
	});
});

describe("from the dashboard", () => {
	test("an order does not lose a song added meanwhile, nor bring back a started one", async () => {
		const { player, edit } = playing("z", "bcd");
		player.queue[2]!.by = "u2";
		expect(await edit(SongEditType.SetQueue, { queue: [item("c"), item("a"), item("b")], before: [link("a"), link("b"), link("c")] })).toBe(200);
		expect(letters(player.queue)).toBe("cbd");
		expect(player.queue[2]!.by).toBe("u2");
	});

	test("an older dashboard's order is still taken as it is", async () => {
		const { player, edit } = playing("z", "abc");
		expect(await edit(SongEditType.SetQueue, { queue: [item("c"), item("a")] })).toBe(200);
		expect(letters(player.queue)).toBe("ca");
	});

	test("two people skipping one song skip only that one", async () => {
		const { player, edit } = playing("a", "bc");
		const skip = () => edit(SongEditType.Skip, { url: link("a") });
		expect(await Promise.all([skip(), skip()])).toEqual([200, { status: 409, error: "song-changed" }]);
		expect(skips).toHaveBeenCalledTimes(1);
		// The next song has started by the time a third one's press arrives
		player.nowPlaying = song("b");
		expect(await skip()).toEqual({ status: 409, error: "song-changed" });
		expect(skips).toHaveBeenCalledTimes(1);
		expect(await edit(SongEditType.Skip, { url: link("b") })).toBe(200);
		expect(skips).toHaveBeenCalledTimes(2);
	});

	test("an older dashboard's second skip of one song does nothing", async () => {
		const { edit } = playing("a", "bc");
		expect(await Promise.all([edit(SongEditType.Skip), edit(SongEditType.Skip)])).toEqual([200, 200]);
		expect(skips).toHaveBeenCalledTimes(1);
	});

	test("a jump made in one song does not move the next", async () => {
		const { player, edit } = playing("b");
		expect(await edit(SongEditType.SetTime, { sec: 50, url: link("a") })).toEqual({ status: 409, error: "song-changed" });
		expect(player.startFrom).toBe(0);
		player.nativePlayback.fetched = { trackId: player.nowPlaying!.videoId!, ms: null };
		expect(await edit(SongEditType.SetTime, { sec: 50, url: link("b") })).toBe(200);
		expect(player.startFrom).toBe(50_000);
	});

	test("a song is removed by what it is, not by where it was", async () => {
		const { player, edit } = playing("z", "abc");
		const remove = () => edit(SongEditType.RemoveSong, { index: 0, url: link("a") });
		expect(await Promise.all([remove(), remove()])).toEqual([200, { status: 409, error: "song-gone" }]);
		expect(letters(player.queue)).toBe("bc");
		expect(await edit(SongEditType.RemoveSong, { index: 2, url: link("c") })).toBe(200);
		expect(letters(player.queue)).toBe("b");
	});

	test("two songs added to a silent player: one plays, the other waits", async () => {
		const info = spyOn(youtube, "getYouTubeVideoInfo").mockResolvedValue({ video_details: { title: "", durationInSec: 200 } } as never);
		try {
			const { player, edit } = playing(null);
			create.mockImplementation(async (url) => song(url.at(-1)!));
			expect(await Promise.all(["a", "b"].map((one) => edit(SongEditType.AddSong, { url: link(one) })))).toEqual([200, 200]);
			expect(player.nowPlaying?.url).toBe(link("a"));
			expect(letters(player.queue)).toBe("b");
		} finally {
			info.mockRestore();
		}
	});
});

test("a skip that got lost can be asked for again, and the next song starts afresh", () => {
	const { player } = playing("a");
	const now = Date.now();
	const clock = spyOn(Date, "now").mockReturnValue(now);
	try {
		player.stop();
		player.stop();
		expect(skips).toHaveBeenCalledTimes(1);
		clock.mockReturnValue(now + 5_000);
		player.stop();
		expect(skips).toHaveBeenCalledTimes(2);
	} finally {
		clock.mockRestore();
	}
	player.playResource(song("b"));
	expect(player.skipping).toBe(false);
	expect(player.skipUnderway).toBe(false);
	player.clearSongTimeouts();
});

describe("in Discord", () => {
	/** Someone running a command, whose reply takes a moment to go out. */
	function caller(guildId: string, userId: string, options: Record<string, unknown> = {}) {
		const said: string[] = [];
		const say = async (content: string | { content: string }) => {
			await Bun.sleep(5);
			said.push(typeof content === "string" ? content : content.content);
		};
		const user = { id: userId, username: userId, bot: false };
		const channel = { id: "voice", members: new Collection([[userId, { user, id: userId }]]) };
		const interaction = {
			guildId,
			guild: { id: guildId, members: { me: null, cache: new Map() }, channels: { cache: new Collection() } },
			user,
			member: { user, id: userId, voice: { channel }, roles: { cache: new Map() }, permissions: { has: () => true } },
			channel: null,
			options: {
				getInteger: (name: string) => options[name] ?? null,
				getBoolean: () => null,
				getFocused: (full?: boolean) => (full ? { name: "index", value: "" } : ""),
			},
			deferReply: async () => {
				await Bun.sleep(5);
				return {};
			},
			reply: say,
			editReply: say,
			respond: async () => {},
		};
		return { said, interaction };
	}

	test("two /skip at once skip one song", async () => {
		const { client, guildId } = playing("a", "bc");
		const people = ["u1", "u2"].map((user) => caller(guildId, user));
		await Promise.all(people.map(({ interaction }) => skipCommand.execute({ interaction, client, language: Language.English } as never)));
		expect(skips).toHaveBeenCalledTimes(1);
		expect(people.map(({ said }) => said[0])).toEqual([
			languageText("skip_song", Language.English, { amount: 1 }),
			languageText("skip_already", Language.English),
		]);
	});

	test("/remove takes out the song that was suggested, though the queue moved", async () => {
		const { client, guildId, player } = playing("z", "abc");
		const { interaction, said } = caller(guildId, "u1", { index: 2 });
		const run = () => removeCommand.execute({ interaction, client, language: Language.English } as never);
		const look = () => removeCommand.autocomplete!({ interaction, client, language: Language.English } as never);
		await look();
		player.queue.shift();
		await run();
		expect(letters(player.queue)).toBe("c");

		player.queue = [item("a"), item("b"), item("c")];
		await look();
		player.queue.splice(1, 1);
		await run();
		expect(letters(player.queue)).toBe("ac");
		expect(said.at(-1)).toBe(languageText("remove_gone", Language.English));
	});
});

test("placeNow goes by the number itself without a list, or with an old one", () => {
	expect(placeNow("u", "l", 1, ["a", "b"])).toBe(1);
	noteSeen("u", "l", ["a", "b"], 0);
	expect(placeNow("u", "l", 1, ["b"], SEEN_MS + 1)).toBe(1);
	noteSeen("u", "l", ["a", "b"], 0);
	expect(placeNow("other", "l", 1, ["b"], 1)).toBe(1);
	expect(placeNow("u", "l", 1, ["b"], 1)).toBe(0);
});

describe("while a song is looked for", () => {
	test("the bot sent away: nothing plays on the player it had", async () => {
		const { client, guildId, player } = playing(null);
		expect(core.destroyAudioPlayer(client, guildId)).toBe(true);
		expect(player.closed).toBe(true);
		await expect(player.load(item("a"))).rejects.toBeInstanceOf(LoadDropped);
		expect(create).not.toHaveBeenCalled();
	});

	test("a helper's player reset: nothing plays on it either", async () => {
		const { client, guildId } = playing(null);
		const key = `${guildId}/h1`;
		const player = new CustomAudioPlayer(guildId, null, 1, { botId: "h1", userId: "h1" });
		helperPlayers.set(key, player);
		const seat = spyOn(native, "helperConnectionIn").mockReturnValue({ key, channelId: "here" } as never);
		try {
			expect(withVoiceScope({ guildId, channelId: "here" }, () => core.destroyAudioPlayer(client, guildId))).toBe(true);
			expect(client.player.get(guildId)?.closed).toBe(false);
			await expect(player.load(item("a"))).rejects.toBeInstanceOf(LoadDropped);
			expect(create).not.toHaveBeenCalled();
		} finally {
			seat.mockRestore();
			helperPlayers.delete(key);
		}
	});

	test("two people starting queue 2 at once share it", async () => {
		const info = spyOn(youtube, "getYouTubeVideoInfo").mockImplementation(
			async (url: string) => ({ video_details: { url, title: "", durationInSec: 200 } }) as never,
		);
		const { player } = playing("z");
		try {
			const results = await Promise.all(["a", "b"].map((one) => queueOnTrack(player, link(one), { number: 2 })));
			expect(results.map((result) => ("error" in result ? result.error : [result.track.queueId, result.created]))).toEqual([[2, true], [2, false]]);
			expect(player.adding).toBe(0);
		} finally {
			info.mockRestore();
			dropExtraQueues(player.voiceKey);
		}
	});

	test("a stop and a new song during the radio's search are left alone", async () => {
		const guildId = `at-once-${nextGuild++}`;
		const client = { player: new Map(), guilds: { cache: new Map() } } as unknown as CustomClient;
		const player = core.getAudioPlayer(client, guildId, null, Language.English)!;
		player.nowPlaying = song("a");
		player.isPlaying = true;
		const search = Promise.withResolvers<boolean>();
		const radio = spyOn(suggest, "topUpRadio").mockReturnValue(search.promise);
		try {
			player.signalIdle();
			player.cleanStop();
			create.mockReturnValue(new Promise(() => {}));
			void player.load(item("b")).catch(() => {});
			search.resolve(false);
			await Bun.sleep(1);
			expect(player.loading?.url).toBe(link("b"));
		} finally {
			radio.mockRestore();
			player.resetAll();
		}
	});
});

describe("two people in two channels", () => {
	let seat: ReturnType<typeof spyOn>;
	afterEach(() => seat.mockRestore());
	const channel = (name: string) => ({ id: name, isVoiceBased: () => true, members: new Map() });
	const guild = {
		id: "two-channels",
		// Discord has not said yet that the bot is in a channel
		members: { me: { voice: { channelId: null } } },
		channels: { cache: new Collection(["one", "two"].map((name) => [name, channel(name)])) },
	} as never;

	test("the bot on its way to one is not there for the other", () => {
		seat = spyOn(native, "getNativeConnection").mockReturnValue({ channelId: "one" } as never);
		expect(core.needsHelper(guild, "one")).toBe(false);
		expect(core.needsHelper(guild, "two")).toBe(native.voiceProblem() !== "failing");
		expect(core.getBotVoiceChannel(guild, { user: { id: "bot" } } as never)?.id).toBe("one");
	});
});
