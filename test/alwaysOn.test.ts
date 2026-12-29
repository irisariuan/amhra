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
import * as core from "../lib/voice/core";
import { sweepLeave } from "../lib/voice/leave";
import * as native from "../lib/voice/native";
import { bindHelperVoice, helperConnections } from "../lib/voice/native";
import { seatLost, type SeatLoss, sentAway } from "../lib/voice/seatLoss";

/** 24/7 mode with helpers, live, on a fleet that only keeps track of seats. */

const dir = mkdtempSync(join(tmpdir(), "always-on-"));
useGuildSettingFile(join(dir, "guilds.json"));

const G = "111111111111111111";
const [LOFI, JAZZ, OTHER] = ["200000000000000001", "200000000000000002", "200000000000000003"];
const MINUTE = 60_000;

/** Who is in each voice channel */
const people: Record<string, string[]> = {};
let mainIn: string | null = null;
let mainJoins = false;
const channelOf = (id: string) => ({
	id,
	type: ChannelType.GuildVoice,
	// By the main bot: only in its own tests, so the helpers take the 24/7 channels in the rest
	get joinable() {
		return mainJoins;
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
				get channel() {
					return mainIn ? channels.get(mainIn) : null;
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
/** The main bot's connection, in place of a real voice session. */
type MainSeat = NonNullable<ReturnType<typeof core.getConnection>> & { channelId: string };
let mainSeat: MainSeat | null = null;
let mainJoined: string[] = [];
function seatMain(channelId: string): MainSeat {
	const end = () => {
		mainSeat = null;
		mainIn = null;
	};
	const seat = { guildId: G, channelId, helper: null, disconnect: end, destroy() {} };
	mainSeat = seat as unknown as MainSeat;
	mainIn = channelId;
	return mainSeat;
}
const spies = [
	running,
	spyOn(native, "voiceReady").mockReturnValue(true),
	spyOn(core, "getConnection").mockImplementation(() => mainSeat ?? undefined),
	spyOn(core, "joinVoice").mockImplementation((to) => {
		mainJoined.push(to.id);
		return seatMain(to.id);
	}),
];
let now = Date.now();
const settle = () => new Promise((resolve) => setTimeout(resolve, 1));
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
	mainJoins = false;
	mainSeat = null;
	mainJoined = [];
	client.player.clear();
});
afterAll(() => {
	for (const spy of spies) spy.mockRestore();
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
		player.queue = [{ url: "https://www.youtube.com/watch?v=bbbbbbbbbbb" }] as never;
		mainIn = LOFI;
		await sweep();
		expect(fleet.where()).toEqual([LOFI]);
		// Seen there once only: this main bot has no connection, and a second
		// look would have it sit down properly
		mainIn = null;
		await sweep();
		mainIn = LOFI;
		player.queue = [];
		player.radioQueue = [{ url: RADIO, repeating: false, title: "Radio" }];
		await sweep();
		expect(fleet.where()).toEqual([]);
	});
});

describe("auto reconnect", () => {
	/** 24/7 on in these channels, going back after these causes (unset: the defaults) */
	const set = (channels: string[], causes?: string[]) =>
		replaceGuildSetting(G, {
			alwaysOn: true,
			...(channels.length ? { alwaysOnChannel: channels } : {}),
			...(causes ? { alwaysOnReturn: causes } : {}),
		} as never);
	/** The main bot loses its seat, its player left behind as the voice code leaves it. */
	function loseMain(cause: SeatLoss["cause"]) {
		const channelId = mainSeat?.channelId as string;
		mainSeat = null;
		mainIn = null;
		seatLost({ guildId: G, channelId, cause, main: true });
	}
	const HOUR = 240;

	beforeEach(() => {
		mainJoins = true;
		fleet.helpers = [];
	});

	test("by default the main bot comes back after a lost connection, not after a person's doing", async () => {
		set([LOFI]);
		await sweep();
		expect(mainIn).toBe(LOFI);
		loseMain("connection");
		await sweep();
		expect(mainIn).toBe(LOFI);
		for (const cause of ["disconnect", "leave"] as const) {
			loseMain(cause);
			// For good: an hour later still
			await sweep(HOUR);
			expect(mainIn).toBeNull();
			replaceGuildSetting(G, {});
			await sweep();
			set([LOFI]);
			await sweep();
			expect(mainIn).toBe(LOFI);
		}
	});

	test("with no channel picked, it waits for a voice program that stopped, then comes back", async () => {
		const ready = spyOn(native, "voiceReady");
		set([]);
		seatMain(LOFI);
		await sweep();
		ready.mockReturnValue(false);
		loseMain("connection");
		await sweep(5);
		expect(mainIn).toBeNull();
		ready.mockReturnValue(true);
		await sweep(HOUR);
		expect(mainIn).toBe(LOFI);
	});

	test("the main bot comes back after what the server chose", async () => {
		for (const cause of ["connection", "disconnect", "leave"] as const) {
			replaceGuildSetting(G, {});
			await sweep();
			set([LOFI], [cause]);
			await sweep();
			loseMain(cause);
			await sweep(6);
			expect(mainIn).toBe(LOFI);
			loseMain(cause === "connection" ? "disconnect" : "connection");
			await sweep(HOUR);
			expect(mainIn).toBeNull();
			client.player.clear();
		}
	});

	test("/disconnect counts as being asked to leave", async () => {
		set([LOFI], ["leave"]);
		await sweep();
		const seat = mainSeat as MainSeat;
		core.disconnectConnection(seat);
		sentAway(seat);
		expect(mainIn).toBeNull();
		await sweep();
		expect(mainIn).toBe(LOFI);
	});

	test("one that keeps dropping comes back less and less often", async () => {
		set([LOFI]);
		await sweep();
		for (let i = 0; i < HOUR; i++) {
			if (mainSeat) loseMain("connection");
			await sweep();
		}
		expect(mainJoined.length).toBeLessThan(20);
		expect(mainJoined.length).toBeGreaterThan(8);
	});

	/** The main bot, moved from LOFI to a channel with someone in it. */
	async function moveMain(to = OTHER) {
		people[to] = ["u1"];
		seatLost({ guildId: G, channelId: LOFI, cause: "move", main: true });
		seatMain(to);
		return client.player.get(G) as CustomAudioPlayer;
	}
	const song = { url: "https://www.youtube.com/watch?v=bbbbbbbbbbb" };

	test("moved to another channel, it goes back once members' songs are over", async () => {
		set([LOFI], ["move"]);
		await sweep();
		const player = await moveMain();
		// One plays and one waits, then the last plays with the radio on, then one is still loading
		playing(player);
		player.nowPlaying = { ...song } as never;
		player.queue = [song] as never;
		await sweep(10);
		expect(mainIn).toBe(OTHER);
		player.queue = [];
		await sweep(10);
		expect(mainIn).toBe(OTHER);
		Object.defineProperty(player, "isPlaying", { value: false, configurable: true });
		await sweep(2);
		expect(mainIn).toBe(OTHER);
		await sweep(6);
		expect(mainIn).toBe(LOFI);
	});

	test("moved with only the radio on, it goes back at once", async () => {
		set([LOFI], ["move"]);
		await sweep();
		const player = await moveMain();
		playing(player);
		player.nowPlaying = { ...song, radio: true } as never;
		await sweep(2);
		expect(mainIn).toBe(LOFI);
	});

	test("a song waiting to start keeps it there", async () => {
		set([LOFI], ["move"]);
		await sweep();
		const player = await moveMain();
		player.customSetting.autoSuggest = false;
		people[OTHER] = [];
		player.queue = [song] as never;
		// Within the minute it may be alone
		await sweep(3);
		expect(mainIn).toBe(OTHER);
	});

	test("moved into another 24/7 channel, it goes back and that one gets a helper again", async () => {
		fleet.helpers = ["h1"];
		set([LOFI, JAZZ], ["move"]);
		await sweep(2);
		expect(mainIn).toBe(LOFI);
		expect(fleet.where()).toEqual([JAZZ]);
		await moveMain(JAZZ);
		await sweep(10);
		expect(mainIn).toBe(LOFI);
		expect(fleet.where()).toEqual([JAZZ]);
	});

	test("it stays where it was moved when a helper took its channel, or the choice was unticked", async () => {
		set([LOFI], ["move"]);
		await sweep();
		await moveMain();
		set([LOFI], []);
		await sweep(10);
		expect(mainIn).toBe(OTHER);

		set([LOFI], ["move"]);
		fleet.helpers = ["h1"];
		seatMain(LOFI);
		await sweep();
		await moveMain();
		await callHelper(client, channel(LOFI));
		await sweep(10);
		expect(mainIn).toBe(OTHER);
		expect(fleet.where()).toEqual([LOFI]);
	});

	test("moved without that chosen, it stays where it was put", async () => {
		set([LOFI]);
		await sweep();
		people[OTHER] = ["u1"];
		seatLost({ guildId: G, channelId: LOFI, cause: "move", main: true });
		seatMain(OTHER);
		await sweep(10);
		expect(mainIn).toBe(OTHER);
	});

	test("used in another channel, it goes back only where that is chosen", async () => {
		for (const [causes, expected] of [[["session"], LOFI], [[], null]] as const) {
			replaceGuildSetting(G, {});
			mainSeat = null;
			await sweep();
			set([LOFI], [...causes]);
			await sweep(2);
			seatMain(OTHER);
			// Nobody there: it leaves under the normal rules
			await sweep(80);
			expect(mainIn).toBe(expected);
			client.player.clear();
		}
	});

	test("with no channel picked, it goes back to where it was", async () => {
		set([]);
		await sweep();
		seatMain(JAZZ);
		await sweep();
		loseMain("connection");
		await sweep();
		expect(mainIn).toBe(JAZZ);
		loseMain("disconnect");
		await sweep(HOUR);
		expect(mainIn).toBeNull();
	});

	test("with no channel picked, drops far apart do not add up to a longer wait", async () => {
		set([]);
		await sweep();
		seatMain(JAZZ);
		for (let i = 0; i < 6; i++) {
			await sweep(30);
			loseMain("connection");
			await sweep();
			expect(mainIn).toBe(JAZZ);
		}
	});

	test("helpers restarted for an upgrade come back whatever was chosen", async () => {
		mainJoins = false;
		fleet.helpers = ["h1"];
		set([LOFI], []);
		await sweep();
		fleet.lose("h1", "restarted");
		await sweep();
		expect(fleet.where()).toEqual([LOFI]);
	});

	test("a helper comes back after what the server chose", async () => {
		mainJoins = false;
		fleet.helpers = ["h1"];
		set([LOFI], ["disconnect", "move"]);
		await sweep();
		for (const [reason, back] of [["removed", true], ["moved", true], ["sidecarExited", false]] as const) {
			fleet.lose("h1", reason);
			await sweep(30);
			expect(fleet.where()).toEqual(back ? [LOFI] : []);
		}
	});
});
