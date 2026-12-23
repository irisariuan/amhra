import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType, Collection } from "discord.js";
import mixCommand from "../commands/slash/mix";
import playCommand from "../commands/slash/play";
import radioCommand from "../commands/slash/radio";
import scheduleCommand from "../commands/slash/schedule";
import type { CustomAudioPlayer, CustomClient } from "../lib/custom";
import * as fleetModule from "../lib/fleet/fleet";
import { helperPlayers } from "../lib/fleet/players";
import { withVoiceScope } from "../lib/fleet/scope";
import { replaceGuildSetting, useGuildSettingFile } from "../lib/guildSetting";
import { Language } from "../lib/interaction";
import { languageText } from "../lib/language";
import { type DashboardMember, handleSongInterruption } from "../lib/server/songEdit";
import { SongEditType } from "../lib/server/event";
import { SongEditRequestSchema } from "../lib/server/schema";
import * as core from "../lib/voice/core";
import { helperResting } from "../lib/voice/alwaysOn";
import { queueOnTrack } from "../lib/voice/mix";
import { sweepLeave } from "../lib/voice/leave";
import * as youtube from "../lib/youtube";
import * as native from "../lib/voice/native";
import { extraQueues } from "../lib/voice/queues";
import * as scheduleModule from "../lib/voice/schedule";
import { addSchedule, bindSchedules, clearSchedules, listSchedules } from "../lib/voice/schedule";

/** Every command works on a helper: its own mix, radio and schedules, apart from the main bot's. */

const dir = mkdtempSync(join(tmpdir(), "helper-commands-"));
useGuildSettingFile(join(dir, "guilds.json"));

const G = "111111111111111119";
const [MAIN, HERE] = ["200000000000000011", "200000000000000012"];
const KEY = `${G}/h1`;
const MINUTE = 60_000;

const people = (n: number) => new Collection(Array.from({ length: n }, (_, i) => [`p${i}`, { user: { bot: false } }]));
let listeners = 1;
const channelOf = (id: string) => ({
	id,
	type: ChannelType.GuildVoice,
	joinable: true,
	isVoiceBased: () => true,
	isSendable: () => false,
	guildId: G,
	get guild() {
		return guild;
	},
	get members() {
		return people(listeners);
	},
});
const channels = new Collection([MAIN, HERE].map((id) => [id, channelOf(id)]));
const guild = {
	id: G,
	preferredLocale: "en-US",
	channels: { cache: channels },
	voiceStates: { cache: new Map() },
	// The main bot is busy in another channel
	members: { me: { voice: { channelId: MAIN as string | null } }, cache: new Map() },
};
/** What was posted in text channels */
const posted: [string, string][] = [];
const client = Object.assign(new EventEmitter(), {
	guilds: { cache: new Map([[G, guild]]) },
	channels: { fetch: async (id: string) => ({ isSendable: () => true, send: async (m: { content: string }) => void posted.push([id, m.content]) }), cache: new Map() },
	player: new Map<string, CustomAudioPlayer>(),
	user: { id: "main-bot" },
}) as unknown as CustomClient;

type Sent = { type: string; queueId?: string | null };
class FakeFleet extends EventEmitter {
	seats = new Map<string, string>();
	sent: Sent[] = [];
	status() {
		return [{ id: "h1", guildIds: [G], seats: [] }];
	}
	hasFreeHelper() {
		return !this.seats.size;
	}
	async join(_guild: string, to: string) {
		this.seats.set("h1", to);
		return { botId: "h1", userId: "user-h1" };
	}
	isSeated() {
		return this.seats.has("h1");
	}
	voice(_botId: string, command: Sent) {
		this.sent.push(command);
		return true;
	}
	leave() {
		this.seats.clear();
	}
	lose(reason: string) {
		this.seats.clear();
		this.emit("left", { botId: "h1", guildId: G, reason });
	}
}
let fleet = new FakeFleet();

let mainSeat: object | undefined = { channelId: MAIN, subscribe: () => undefined };
const spies = [
	spyOn(fleetModule, "runningFleet").mockImplementation(() => fleet as never),
	spyOn(native, "nativeVoiceActive").mockReturnValue(true),
	spyOn(native, "getNativeConnection").mockImplementation((id) => (id === G ? (mainSeat as never) : undefined)),
	spyOn(core, "getVideoInfo").mockResolvedValue({ video_details: { title: "Song", url: "https://www.youtube.com/watch?v=aaaaaaaaaaa", durationInSec: 100 } } as never),
];

const inHere = <T>(body: () => T) => withVoiceScope({ guildId: G, channelId: HERE }, body);
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const seat = () => native.joinHelperVoice(channels.get(HERE) as never);
const playerHere = (queue = 1) =>
	inHere(() => core.getAudioPlayer(client, G, null, Language.English, { createPlayer: true, queue })) as CustomAudioPlayer;

/** A slash command typed by someone in the helper's channel; the text of its last answer. */
async function run(command: { execute: (args: never) => unknown }, options: Record<string, unknown>, inVoice = true) {
	let said = "";
	const answer = async (reply: string | { content?: string }) => {
		said = typeof reply === "string" ? reply : (reply.content ?? "");
	};
	const get = (name: string) => options[name] ?? null;
	const user = { id: "u1", username: "u", displayName: "u", tag: "u" };
	const interaction = {
		guild,
		guildId: G,
		channel: channels.get(HERE),
		channelId: "text",
		user,
		member: { user, id: "u1", voice: inVoice ? { channel: channels.get(HERE), channelId: HERE } : { channel: null, channelId: null }, roles: { cache: new Map() }, permissions: { has: () => true } },
		options: { getSubcommand: () => options.sub, getString: get, getInteger: get, getNumber: get, getBoolean: get },
		reply: answer,
		editReply: answer,
		deferReply: async () => {},
	};
	const go = () => command.execute({ interaction, client, language: Language.English } as never);
	await (inVoice ? inHere(go) : go());
	return said;
}
const inAnHour = () => String(Math.floor((Date.now() + 60 * MINUTE) / 1000));

bindSchedules(client);
beforeEach(() => {
	for (const connection of native.helperConnections()) connection.disconnect();
	clearSchedules(G);
	client.player.clear();
	replaceGuildSetting(G, {});
	listeners = 1;
	guild.members.me.voice.channelId = MAIN;
	mainSeat = { channelId: MAIN, subscribe: () => undefined };
	fleet = new FakeFleet();
	native.bindHelperVoice(fleet as never);
});
afterAll(() => {
	for (const connection of native.helperConnections()) connection.disconnect();
	clearSchedules(G);
	for (const spy of spies) spy.mockRestore();
	rmSync(dir, { recursive: true, force: true });
});

describe("queues mixed in on a helper", () => {
	test("are the helper's own, and play through it", async () => {
		await seat();
		const main = core.getAudioPlayer(client, G, null, Language.English, { createPlayer: true, queue: 2 });
		const here = playerHere(2);
		expect(here).not.toBe(main);
		expect(here.voiceKey).toBe(KEY);
		expect(extraQueues(KEY)).toEqual([here]);
		expect(extraQueues(G)).toEqual([main as CustomAudioPlayer]);
		await settle();
		expect(fleet.sent.some((command) => command.type === "setQueueVolume" && command.queueId === "2")).toBe(true);
	});

	test("move on when their song ends, and go when the helper leaves", async () => {
		await seat();
		const here = playerHere(2);
		const main = core.getAudioPlayer(client, G, null, Language.English, { createPlayer: true, queue: 2 });
		const idle = spyOn(here, "signalIdle").mockImplementation(() => {});
		fleet.emit("voice", { botId: "h1", event: { type: "finished", guildId: G, queueId: "2", trackId: "x" } });
		expect(idle).toHaveBeenCalledTimes(1);
		fleet.lose("moved");
		expect(here.closed).toBe(true);
		expect(extraQueues(KEY)).toEqual([]);
		expect(main?.closed).toBe(false);
	});

	test("keep a helper in an empty 24/7 channel from being lent while one plays", async () => {
		replaceGuildSetting(G, { alwaysOn: true, alwaysOnChannel: [HERE] });
		await seat();
		playerHere().addToQueue("https://www.youtube.com/watch?v=aaaaaaaaaaa");
		const here = playerHere(2);
		listeners = 0;
		sweepLeave(client, Date.now());
		sweepLeave(client, Date.now() + 60 * MINUTE);
		expect(helperResting(client, G, HERE)).toBe(true);
		here.isPlaying = true;
		expect(helperResting(client, G, HERE)).toBe(false);
	});

	test("/mix add on a helper that has left says so", async () => {
		await seat();
		const main = playerHere();
		fleet.lose("moved");
		expect(await queueOnTrack(main, "https://www.youtube.com/watch?v=aaaaaaaaaaa")).toEqual({ error: "left" });
	});

	test("/mix volume and /mix list act on the helper's", async () => {
		await seat();
		const here = playerHere(2);
		const main = core.getAudioPlayer(client, G, null, Language.English, { createPlayer: true, queue: 2 });
		await run(mixCommand, { sub: "volume", queue: 2, volume: 30 });
		expect(here.volume).toBe(0.3);
		expect(main?.volume).toBe(1);
		expect(await run(mixCommand, { sub: "list" })).toContain("30");
	});

	test("keep the helper in its channel while they play", async () => {
		await seat();
		playerHere(2).isPlaying = true;
		sweepLeave(client, Date.now());
		sweepLeave(client, Date.now() + 60 * MINUTE);
		expect(helperPlayers.has(KEY)).toBe(true);
	});
});

describe("radio on a helper", () => {
	test("/radio turns it on where the helper sits, and leaves the main bot's alone", async () => {
		await seat();
		const main = core.getAudioPlayer(client, G, null, Language.English);
		await run(radioCommand, { enabled: true });
		expect(playerHere().customSetting.autoSuggest).toBe(true);
		expect(main?.customSetting.autoSuggest).toBeFalsy();
		await run(radioCommand, {});
		expect(playerHere().customSetting.autoSuggest).toBe(false);
	});

	test("/radio sends for a free helper, whatever the main bot's radio is", async () => {
		const main = core.getAudioPlayer(client, G, null, Language.English) as CustomAudioPlayer;
		main.customSetting.autoSuggest = true;
		await run(radioCommand, {});
		expect(fleet.seats.get("h1")).toBe(HERE);
		expect(playerHere().customSetting.autoSuggest).toBe(true);
		expect(main.customSetting.autoSuggest).toBe(true);
	});

	test("/radio off sends for nobody", async () => {
		expect(await run(radioCommand, { enabled: false })).toBe(languageText("not_same_voice", Language.English));
		expect(fleet.seats.size).toBe(0);
	});

	test("a server that starts with the radio on has it on for helpers too", async () => {
		replaceGuildSetting(G, { radio: true });
		await seat();
		expect(playerHere().customSetting.autoSuggest).toBe(true);
	});
});

describe("schedules on a helper", () => {
	const entry = (voiceKey: string, at: number) => ({
		guildId: G,
		voiceKey,
		url: "https://www.youtube.com/watch?v=aaaaaaaaaaa",
		title: "Song",
		at,
		premiere: false,
		channelId: null,
		createdBy: "u",
		language: Language.English,
		queue: 1,
	});

	test("/schedule add puts it on a helper that comes for it", async () => {
		await run(scheduleCommand, { sub: "add", search: "https://www.youtube.com/watch?v=aaaaaaaaaaa", time: `<t:${inAnHour()}>` });
		expect(fleet.seats.get("h1")).toBe(HERE);
		expect(listSchedules(KEY)).toHaveLength(1);
		expect(listSchedules(G)).toEqual([]);
	});

	test("cancel by number only reaches the ones on the bot here", async () => {
		await seat();
		addSchedule(entry(G, Date.now() + MINUTE));
		addSchedule(entry(KEY, Date.now() + 2 * MINUTE));
		await run(scheduleCommand, { sub: "cancel", index: 1 });
		expect(listSchedules(KEY)).toEqual([]);
		expect(listSchedules(G)).toHaveLength(1);
	});

	test("hold the helper in its channel, and go when it leaves", async () => {
		await seat();
		addSchedule(entry(KEY, Date.now() + 120 * MINUTE));
		addSchedule(entry(G, Date.now() + 120 * MINUTE));
		sweepLeave(client, Date.now());
		sweepLeave(client, Date.now() + 60 * MINUTE);
		expect(fleet.seats.size).toBe(1);
		fleet.lose("removed");
		expect(listSchedules(KEY)).toEqual([]);
		expect(listSchedules(G)).toHaveLength(1);
	});

	test("/schedule add lands on a helper here, also when the one here is moved during the search", async () => {
		await seat();
		const search = spyOn(youtube, "searchYouTube").mockImplementation((async () => {
			fleet.lose("moved");
			return [{ url: "https://www.youtube.com/watch?v=aaaaaaaaaaa", title: "Song" }];
		}) as never);
		try {
			await run(scheduleCommand, { sub: "add", search: "a song", time: `<t:${inAnHour()}>` });
		} finally {
			search.mockRestore();
		}
		expect(fleet.seats.get("h1")).toBe(HERE);
		expect(listSchedules(KEY)).toHaveLength(1);
		expect(listSchedules(G)).toEqual([]);
	});

	test("/schedule add lands on a helper here when the main bot is taken elsewhere during the search", async () => {
		mainSeat = undefined;
		guild.members.me.voice.channelId = null;
		const search = spyOn(youtube, "searchYouTube").mockImplementation((async () => {
			mainSeat = { channelId: MAIN, subscribe: () => undefined };
			guild.members.me.voice.channelId = MAIN;
			return [{ url: "https://www.youtube.com/watch?v=aaaaaaaaaaa", title: "Song" }];
		}) as never);
		try {
			await run(scheduleCommand, { sub: "add", search: "a song", time: `<t:${inAnHour()}>` });
		} finally {
			search.mockRestore();
		}
		expect(listSchedules(KEY)).toHaveLength(1);
		expect(listSchedules(G)).toEqual([]);
	});

	test("lost with a helper, are said to be, once per chat", async () => {
		await seat();
		addSchedule({ ...entry(KEY, Date.now() + MINUTE), channelId: "text", title: "One" });
		addSchedule({ ...entry(KEY, Date.now() + 2 * MINUTE), channelId: "text", title: "Two" });
		posted.length = 0;
		fleet.lose("moved");
		await settle();
		expect(posted).toHaveLength(1);
		expect(posted[0]?.[0]).toBe("text");
		expect(posted[0]?.[1]).toContain("One");
		expect(posted[0]?.[1]).toContain("Two");
	});

	test("are all listed, and cancelled by the same numbers, from outside every bot's channel", async () => {
		await seat();
		addSchedule({ ...entry(KEY, Date.now() + MINUTE), title: "On the helper" });
		addSchedule({ ...entry(G, Date.now() + 2 * MINUTE), title: "On the main bot" });
		const list = await run(scheduleCommand, { sub: "list" }, false);
		expect(list.indexOf("On the helper")).toBeGreaterThan(0);
		expect(list.indexOf("On the main bot")).toBeGreaterThan(list.indexOf("On the helper"));
		await run(scheduleCommand, { sub: "cancel", index: 1 }, false);
		expect(listSchedules(KEY)).toEqual([]);
		expect(listSchedules(G)).toHaveLength(1);
	});

	test("cut in on the helper, not on the main bot", async () => {
		await seat();
		const main = core.getAudioPlayer(client, G, null, Language.English) as CustomAudioPlayer;
		const here = playerHere();
		const resource = spyOn(core, "createResource").mockResolvedValue({ title: "Song" } as never);
		const onMain = spyOn(main, "interruptWith").mockReturnValue(false);
		const onHelper = spyOn(here, "interruptWith").mockReturnValue(false);
		const realTimeout = globalThis.setTimeout;
		// The ten-second warning, over at once
		const quick = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
			realTimeout(run, Math.min(ms ?? 0, 1))) as never);
		const clock = Date.now();
		const time = spyOn(Date, "now").mockImplementation(() => clock);
		try {
			inHere(() => addSchedule(entry(KEY, clock)));
			await new Promise((resolve) => realTimeout(resolve, 5));
			time.mockImplementation(() => clock + 11_000);
			await new Promise((resolve) => realTimeout(resolve, 40));
			expect(onHelper).toHaveBeenCalledTimes(1);
			expect(onMain).not.toHaveBeenCalled();
		} finally {
			for (const spy of [resource, quick, time]) spy.mockRestore();
		}
	});
});

describe("scheduling where the server keeps things to DJs", () => {
	const url = "https://www.youtube.com/watch?v=aaaaaaaaaaa";
	const DJ_ROLE = "300000000000000011";
	const refusal = languageText("dj_only_command", Language.English);
	const someone: DashboardMember = { discordId: "u1", dj: false, blocked: false, off: () => false, author: {} };
	const premieres = () =>
		spyOn(scheduleModule, "findUpcoming").mockResolvedValue({ url, title: "Premiere", startsAt: Date.now() + 60 * MINUTE } as never);
	/** Gives whoever types the commands these roles */
	const holds = (...roles: string[]) =>
		guild.members.cache.set("u1", { guild, permissions: { has: () => false }, roles: { cache: new Map(roles.map((id) => [id, {}])) } });
	const addFromDashboard = (who: DashboardMember) =>
		handleSongInterruption(client, SongEditRequestSchema.parse({ action: SongEditType.AddSong, guildId: G, helperId: "h1", detail: { url } }), who);

	beforeEach(() => {
		replaceGuildSetting(G, { djOnly: true, roles: { [DJ_ROLE]: ["dj"] } });
		holds();
	});
	afterEach(() => void guild.members.cache.clear());

	test("/schedule add is for DJs, and brings no helper for others", async () => {
		expect(await run(scheduleCommand, { sub: "add", search: url, time: inAnHour() })).toBe(refusal);
		expect(fleet.seats.size).toBe(0);
		holds(DJ_ROLE);
		await run(scheduleCommand, { sub: "add", search: url, time: inAnHour() });
		expect(listSchedules(KEY)).toHaveLength(1);
	});

	test("/schedule add is for everyone while the setting is off", async () => {
		replaceGuildSetting(G, {});
		await run(scheduleCommand, { sub: "add", search: url, time: inAnHour() });
		expect(listSchedules(KEY)).toHaveLength(1);
	});

	test("/play of a premiere schedules it for DJs only", async () => {
		const found = premieres();
		try {
			expect(await run(playCommand, { search: url })).toBe(refusal);
			expect(listSchedules(KEY)).toHaveLength(0);
			expect(playerHere().queue).toHaveLength(0);
			holds(DJ_ROLE);
			await run(playCommand, { search: url });
			expect(listSchedules(KEY)).toHaveLength(1);
		} finally {
			found.mockRestore();
		}
	});

	test("so does adding a premiere from the dashboard", async () => {
		await seat();
		const here = playerHere();
		const found = premieres();
		try {
			expect(await addFromDashboard(someone)).toEqual({ status: 403, error: "dj-only" });
			expect(listSchedules(KEY)).toHaveLength(0);
			expect(here.queue).toHaveLength(0);
			expect(await addFromDashboard({ ...someone, dj: true })).toBe(202);
			expect(listSchedules(KEY)).toHaveLength(1);
		} finally {
			found.mockRestore();
		}
	});
});
