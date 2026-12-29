import { afterAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType, Collection } from "discord.js";
import type { CustomAudioPlayer, CustomClient } from "../lib/custom";
import * as fleetModule from "../lib/fleet/fleet";
import { helperPlayers } from "../lib/fleet/players";
import { replaceGuildSetting, useGuildSettingFile } from "../lib/guildSetting";
import {
	callHelper,
	channelsAwaitingBot,
	claimHelper,
	helperAvailable,
	helperIdle,
	helperSeatLost,
} from "../lib/voice/alwaysOn";
import { Language } from "../lib/interaction";
import { bindAutoJoin } from "../lib/voice/autoJoin";
import { botForCaller } from "../lib/voice/callerBot";
import { sweepLeave } from "../lib/voice/leave";
import * as native from "../lib/voice/native";
import { bindHelperVoice, helperConnections } from "../lib/voice/native";

/** Auto-join with helpers, live, on a fleet that only keeps track of seats. The main bot sits in MAIN. */

const dir = mkdtempSync(join(tmpdir(), "auto-join-"));
useGuildSettingFile(join(dir, "guilds.json"));

const G = "111111111111111112";
const [MAIN, B, C] = ["300000000000000001", "300000000000000002", "300000000000000003"];
const MINUTE = 60_000;

/**
 * Whether the main bot may join channels. It has no connection behind its seat
 * here, so a 24/7 sweep would send it, and not a helper, wherever it may go.
 */
let mainMayJoin = true;
const people: Record<string, string[]> = {};
const channelOf = (id: string) => ({
	id,
	type: ChannelType.GuildVoice,
	get joinable() {
		return mainMayJoin;
	},
	isVoiceBased: () => true,
	isSendable: () => false,
	guildId: G,
	get guild() {
		return guild;
	},
	get members() {
		return new Collection((people[id] ?? []).map((person) => [person, { user: { bot: false } }]));
	},
});
const channels = new Collection([MAIN, B, C].map((id) => [id, channelOf(id)]));
const guild = {
	id: G,
	preferredLocale: "en-US",
	afkChannelId: null,
	channels: { cache: channels },
	voiceStates: { cache: new Map() },
	members: { me: { voice: { channelId: MAIN } } },
};
const client = Object.assign(new EventEmitter(), {
	guilds: { cache: new Map([[G, guild]]) },
	player: new Map(),
}) as unknown as CustomClient;
bindAutoJoin(client);
const channel = (id: string) => channels.get(id) as unknown as Parameters<typeof callHelper>[1];

class FakeFleet extends EventEmitter {
	helpers = ["h1"];
	seats = new Map<string, string>();
	joins: string[] = [];
	refuse: "timedOut" | "botLost" | null = null;
	status() {
		return this.helpers.map((id) => ({ id, guildIds: [G], seats: [] }));
	}
	freeHelpers() {
		return this.helpers.length - this.seats.size;
	}
	hasFreeHelper() {
		return this.freeHelpers() > 0;
	}
	seatedChannels() {
		return [...this.seats.values()];
	}
	async join(_guild: string, to: string) {
		this.joins.push(to);
		await new Promise((resolve) => setTimeout(resolve, 5));
		if (this.refuse) throw new fleetModule.JoinRefused(this.refuse);
		const botId = this.helpers.find((id) => !this.seats.has(id));
		if (!botId) throw new fleetModule.JoinRefused("noFreeBot");
		this.seats.set(botId, to);
		return { botId, userId: `user-${botId}` };
	}
	isSeated(botId: string) {
		return this.seats.has(botId);
	}
	voice() {
		return true;
	}
	leave(botId: string) {
		this.seats.delete(botId);
	}
}

let fleet = new FakeFleet();
const running = spyOn(fleetModule, "runningFleet").mockImplementation(() => fleet as never);
const voice = spyOn(native, "voiceReady").mockReturnValue(true);
let now = Date.now();
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
function pass(ms: number) {
	now += ms;
	setSystemTime(new Date(now));
}
async function sweep(times = 1) {
	for (let i = 0; i < times; i++) {
		pass(15_000);
		sweepLeave(client, now);
		await settle();
	}
}
/** Someone goes to a channel, from none. */
function arrive(id: string, person = "u1") {
	for (const list of Object.values(people)) {
		if (list.includes(person)) list.splice(list.indexOf(person), 1);
	}
	people[id].push(person);
	client.emit(
		"voiceStateUpdate",
		{ channelId: null } as never,
		{ channelId: id, channel: channels.get(id), guild, member: { user: { bot: false } } } as never,
	);
}
const player = () => helperPlayers.get(`${G}/h1`) as CustomAudioPlayer;
const left: boolean[] = [];

beforeEach(async () => {
	replaceGuildSetting(G, {});
	for (const seat of helperConnections()) seat.disconnect();
	// Past every wait an earlier test left behind
	pass(60 * MINUTE);
	await sweep();
	fleet = new FakeFleet();
	left.length = 0;
	mainMayJoin = true;
	bindHelperVoice(fleet as never, (seat, reason, _player, hadMusic) => {
		left.push(hadMusic);
		helperSeatLost(seat.guildId, seat.channelId, reason);
	});
	for (const id of channels.keys()) people[id] = [];
	replaceGuildSetting(G, { autoJoin: true });
});
afterAll(() => {
	running.mockRestore();
	voice.mockRestore();
	setSystemTime();
	for (const seat of helperConnections()) seat.disconnect();
	replaceGuildSetting(G, {});
	rmSync(dir, { recursive: true, force: true });
});

describe("auto-join with helpers", () => {
	test("one helper follows, with a player, however many arrive", async () => {
		arrive(MAIN, "u0");
		arrive(B);
		arrive(B, "u2");
		await settle();
		arrive(B, "u3");
		await settle();
		expect(fleet.joins).toEqual([B]);
		expect(player()).toBeDefined();
	});

	test("a helper nobody used is taken by /play elsewhere, with people around it", async () => {
		arrive(B);
		await settle();
		expect(helperAvailable(client, G, C)).toBe(true);
		expect(helperIdle(client, G, B)).toBe(true);
		await callHelper(client, channel(C));
		expect(fleet.seatedChannels()).toEqual([C]);
		// Called there, not auto-joined: it is not taken in turn
		people[C] = ["u2"];
		expect(helperAvailable(client, G, B)).toBe(false);
	});

	test("one that played, has a queue, or was asked for is not taken", async () => {
		arrive(B);
		await settle();
		player().queue = [{ url: "x" }] as never;
		expect(helperAvailable(client, G, C)).toBe(false);
		player().queue = [];
		expect(helperAvailable(client, G, C)).toBe(true);
		player().playCounter = 1;
		expect(helperAvailable(client, G, C)).toBe(false);
		player().playCounter = 0;
		claimHelper(G, B);
		expect(helperAvailable(client, G, C)).toBe(false);
		expect(helperIdle(client, G, B)).toBe(false);
	});

	test("/play while the helper is on its way makes it theirs, even in a channel just emptied", async () => {
		arrive(B);
		const called = callHelper(client, channel(B));
		people[B] = [];
		await called;
		await settle();
		expect(fleet.joins).toEqual([B]);
		expect(fleet.seatedChannels()).toEqual([B]);
		expect(helperAvailable(client, G, C)).toBe(false);
	});

	test("while the main bot's voice program keeps stopping, helpers still come", async () => {
		const problem = spyOn(native, "voiceProblem").mockReturnValue("failing");
		voice.mockReturnValue(false);
		try {
			const bot = botForCaller(client, guild as never, channel(B), Language.English);
			if ("refusal" in bot) throw new Error(bot.refusal);
			expect(bot.wantsHelper).toBe(true);
			expect(await bot.bring()).toBe(true);
			expect(fleet.seatedChannels()).toEqual([B]);
			// The one helper is there now: that channel is served, no other
			expect(botForCaller(client, guild as never, channel(B), Language.English)).toMatchObject({ wantsHelper: false });
			expect(botForCaller(client, guild as never, channel(C), Language.English)).toHaveProperty("refusal");
			problem.mockReturnValue("missing");
			expect(botForCaller(client, guild as never, channel(B), Language.English)).toHaveProperty("refusal");
		} finally {
			problem.mockRestore();
			voice.mockReturnValue(true);
		}
	});

	test("it leaves at once when everyone has gone, and can follow to the next channel", async () => {
		arrive(B);
		people[B] = [];
		await settle();
		expect(fleet.seatedChannels()).toEqual([]);
		arrive(C);
		await settle();
		expect(fleet.seatedChannels()).toEqual([C]);
	});

	test("a channel it cannot enter is not tried again for a few minutes", async () => {
		fleet.refuse = "timedOut";
		arrive(B);
		await settle();
		for (let i = 0; i < 10; i++) {
			arrive(B, `u${i}`);
			await settle();
		}
		expect(fleet.joins).toHaveLength(1);
		fleet.refuse = null;
		pass(6 * MINUTE);
		arrive(B);
		await settle();
		expect(fleet.seatedChannels()).toEqual([B]);
	});

	test("a failed join does not lose a 24/7 channel its bot", async () => {
		replaceGuildSetting(G, { autoJoin: true, alwaysOn: true, alwaysOnChannel: [B] });
		expect(channelsAwaitingBot(client, G)).toEqual([B]);
		// Kept for the 24/7 channel
		arrive(C);
		await settle();
		expect(fleet.joins).toEqual([]);
		fleet.refuse = "botLost";
		arrive(B);
		mainMayJoin = false;
		// A sweep passes while the join is on its way, and counts it as a bot there
		sweepLeave(client, now);
		await settle();
		expect(fleet.seatedChannels()).toEqual([]);
		fleet.refuse = null;
		await sweep(3);
		expect(fleet.seatedChannels()).toEqual([B]);
	});

	test("nor does a failed /play or /join there", async () => {
		for (const refuse of ["botLost", "timedOut"] as const) {
			mainMayJoin = false;
			replaceGuildSetting(G, { autoJoin: true, alwaysOn: true, alwaysOnChannel: [B] });
			fleet.refuse = refuse;
			const called = callHelper(client, channel(B)).catch((error: Error) => error.message);
			sweepLeave(client, now);
			expect(await called).toContain(refuse);
			fleet.refuse = null;
			await sweep(3);
			expect(fleet.seatedChannels()).toEqual([B]);
			for (const seat of helperConnections()) seat.disconnect();
			replaceGuildSetting(G, {});
			await sweep();
		}
	});

	test("one moved away says whether it had music", async () => {
		for (const queue of [[], [{ url: "x" }]]) {
			arrive(B);
			await settle();
			player().queue = queue as never;
			fleet.seats.clear();
			fleet.emit("left", { botId: "h1", guildId: G, reason: "moved" });
		}
		expect(left).toEqual([false, true]);
	});
});
