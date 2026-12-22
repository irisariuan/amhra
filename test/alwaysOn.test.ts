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
import { callHelper, helperAvailable, helperResting, helperSeatLost } from "../lib/voice/alwaysOn";
import { sweepLeave } from "../lib/voice/leave";
import { clearRadioPicks, markRadioPick } from "../lib/voice/listenHistory";
import { bindHelperVoice, helperConnections } from "../lib/voice/native";

/** 24/7 mode with helpers, live, on a fleet that only keeps track of seats. */

const dir = mkdtempSync(join(tmpdir(), "always-on-"));
useGuildSettingFile(join(dir, "guilds.json"));

const G = "111111111111111111";
const [LOFI, JAZZ, OTHER] = ["200000000000000001", "200000000000000002", "200000000000000003"];
const MINUTE = 60_000;

/** Who is in each voice channel */
const people: Record<string, string[]> = {};
let mainIn: string | null = null;
const channelOf = (id: string) => ({
	id,
	type: ChannelType.GuildVoice,
	// Not by the main bot, so the helpers take the 24/7 channels
	joinable: false,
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
const channels = new Map([LOFI, JAZZ, OTHER].map((id) => [id, channelOf(id)]));
const guild = {
	id: G,
	preferredLocale: "en-US",
	channels: { cache: channels },
	voiceStates: { cache: new Map() },
	members: {
		me: {
			voice: {
				get channelId() {
					return mainIn;
				},
			},
		},
	},
};
const client = { guilds: { cache: new Map([[G, guild]]) }, player: new Map() } as unknown as CustomClient;
const channel = (id: string) => channels.get(id) as unknown as Parameters<typeof callHelper>[1];

class FakeFleet extends EventEmitter {
	helpers = ["h1"];
	seats = new Map<string, string>();
	joins: string[] = [];
	/** What the next joins do instead of being seated */
	refuse: "timedOut" | "botLost" | null = null;
	status() {
		return this.helpers.map((id) => ({ id, guildIds: [G], seats: [] }));
	}
	hasFreeHelper() {
		return this.seats.size < this.helpers.length;
	}
	async join(_guild: string, to: string) {
		this.joins.push(to);
		// Discord answers late: a sweep passes meanwhile
		if (this.refuse) {
			await new Promise((resolve) => setTimeout(resolve, 5));
			throw new fleetModule.JoinRefused(this.refuse);
		}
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
	/** A helper is out of its channel, for the reason the fleet gives */
	lose(botId: string, reason: string) {
		this.seats.delete(botId);
		this.emit("left", { botId, guildId: G, reason });
	}
	where() {
		return [...this.seats.values()].sort();
	}
}

let fleet = new FakeFleet();
const running = spyOn(fleetModule, "runningFleet").mockImplementation(() => fleet as never);
let now = Date.now();
const settle = () => new Promise((resolve) => setTimeout(resolve, 3));
/** Leave sweeps, one every 15 s as in the bot. */
async function sweep(times = 1) {
	for (let i = 0; i < times; i++) {
		now += 15_000;
		setSystemTime(new Date(now));
		sweepLeave(client, now);
		await settle();
	}
}
const keep = (...ids: string[]) => replaceGuildSetting(G, { alwaysOn: true, alwaysOnChannel: ids });

beforeEach(async () => {
	// Off, so each test starts with nothing remembered
	replaceGuildSetting(G, {});
	for (const seat of helperConnections()) seat.disconnect();
	await sweep();
	fleet = new FakeFleet();
	bindHelperVoice(fleet as never, (seat, reason) => helperSeatLost(seat.guildId, seat.channelId, reason));
	for (const id of channels.keys()) people[id] = [];
	mainIn = null;
});
afterAll(() => {
	running.mockRestore();
	setSystemTime();
	for (const seat of helperConnections()) seat.disconnect();
	replaceGuildSetting(G, {});
	rmSync(dir, { recursive: true, force: true });
});

const playerOf = (botId: string) => helperPlayers.get(`${G}/${botId}`) as CustomAudioPlayer;
/** Make a player look as if a song is on, without loading one. */
function playing(player: CustomAudioPlayer, paused = false) {
	Object.defineProperty(player, "isPlaying", { value: true, configurable: true });
	Object.defineProperty(player, "isPaused", { value: paused, configurable: true });
}

describe("24/7 mode with helpers", () => {
	test("each channel gets one, and it stays there alone", async () => {
		fleet.helpers = ["h1", "h2"];
		keep(LOFI, JAZZ);
		await sweep(240);
		expect(fleet.where()).toEqual([LOFI, JAZZ]);
		expect(fleet.joins).toHaveLength(2);
		expect(playerOf("h1").customSetting.autoSuggest).toBe(true);
	});

	test("one that lost its login or connection comes back; one sent away does not", async () => {
		keep(LOFI);
		await sweep();
		for (const reason of ["botGone", "sidecarExited"]) {
			fleet.lose("h1", reason);
			await sweep(30);
			expect(fleet.where()).toEqual([LOFI]);
		}
		for (const reason of ["removed", "moved"]) {
			keep();
			await sweep();
			keep(LOFI);
			await sweep(2);
			expect(fleet.where()).toEqual([LOFI]);
			fleet.lose("h1", reason);
			await sweep(30);
			expect(fleet.where()).toEqual([]);
		}
	});

	test("a join Discord did not answer is tried again, every few minutes", async () => {
		keep(LOFI);
		fleet.refuse = "timedOut";
		await sweep(60);
		expect(fleet.joins.length).toBeGreaterThanOrEqual(2);
		expect(fleet.joins.length).toBeLessThanOrEqual(4);
		fleet.refuse = null;
		await sweep(21);
		expect(fleet.where()).toEqual([LOFI]);
	});

	test("one that keeps dying is sent less and less often", async () => {
		keep(LOFI);
		await sweep();
		for (let i = 0; i < 240; i++) {
			if (fleet.seats.has("h1")) fleet.lose("h1", "sidecarExited");
			await sweep();
		}
		// An hour of it: every five minutes in the end, not every 15 seconds
		expect(fleet.joins.length).toBeLessThan(20);
		expect(fleet.joins.length).toBeGreaterThan(8);
	});

	test("with none free, one is lent from an empty channel and goes back after", async () => {
		keep(LOFI);
		await sweep();
		people[OTHER] = ["u1"];
		expect(helperAvailable(client, G, OTHER)).toBe(true);
		await callHelper(client, channel(OTHER));
		expect(fleet.where()).toEqual([OTHER]);
		await sweep(8);
		expect(fleet.where()).toEqual([OTHER]);
		// Everyone left: it leaves under the normal rules, and returns
		people[OTHER] = [];
		await sweep(80);
		expect(fleet.where()).toEqual([LOFI]);
	});

	test("one with people in its channel is not lent", async () => {
		keep(LOFI);
		await sweep();
		people[LOFI] = ["u1"];
		people[OTHER] = ["u2"];
		expect(helperAvailable(client, G, OTHER)).toBe(false);
		await expect(callHelper(client, channel(OTHER))).rejects.toThrow("noFreeBot");
		expect(fleet.where()).toEqual([LOFI]);
	});

	test("a song left paused in an empty channel counts as resting after a while", async () => {
		keep(LOFI);
		await sweep();
		playing(playerOf("h1"), true);
		expect(helperResting(client, G, LOFI)).toBe(false);
		await sweep(80);
		expect(helperResting(client, G, LOFI)).toBe(true);
		people[LOFI] = ["u1"];
		expect(helperResting(client, G, LOFI)).toBe(false);
	});

	test("the main bot moved in: a helper on the radio leaves, one playing a person's song stays", async () => {
		const RADIO = "https://www.youtube.com/watch?v=aaaaaaaaaaa";
		keep(LOFI);
		await sweep();
		people[LOFI] = ["u1"];
		const player = playerOf("h1");
		playing(player);
		player.queue = [{ url: RADIO }] as never;
		mainIn = LOFI;
		await sweep();
		expect(fleet.where()).toEqual([LOFI]);
		// Seen there once only: this main bot has no connection, and a second
		// look would have it sit down properly
		mainIn = null;
		await sweep();
		mainIn = LOFI;
		markRadioPick(player.voiceKey, RADIO);
		await sweep();
		expect(fleet.where()).toEqual([]);
		clearRadioPicks(player.voiceKey);
	});
});
