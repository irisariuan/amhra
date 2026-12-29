import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Account } from "@prisma/client";
import { ChannelType, Collection, PermissionFlagsBits } from "discord.js";
import express from "express";
import type { CustomAudioPlayer, CustomClient } from "../lib/custom";
import { noteLinkOwner, useDashboardLinkFile } from "../lib/dashboardLinkOwner";
import { Permission } from "../lib/db/permission";
import { setGuildSetting, useGuildSettingFile } from "../lib/guildSetting";
import { mayBring } from "../lib/server/playerPlan";
import * as alwaysOn from "../lib/voice/alwaysOn";
import * as core from "../lib/voice/core";
import { JoinRefused } from "../lib/fleet/fleet";
import * as memberBlock from "../lib/memberBlock";
import * as native from "../lib/voice/native";
import * as queues from "../lib/voice/queues";
import * as schedule from "../lib/voice/schedule";

/** Sending a bot into voice from the dashboard: who may, where to, and which bot goes. */

const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const { joinableFor, joinFor, registerJoinRoutes } = await import("../lib/server/joinRoutes");
const { playersFor } = await import("../lib/server/playerAccess");
const discordAuth = await import("../lib/auth/discord");
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

const dir = mkdtempSync(join(tmpdir(), "join-routes-"));
useGuildSettingFile(join(dir, "guilds.json"));
useDashboardLinkFile(join(dir, "links.json"));

const G = "111111111111111131";
const OTHER = "111111111111111132";
const [LOUNGE, STUDIO, SECRET, LOCKED, STAGE, AFK] = [1, 2, 3, 4, 5, 6].map((n) => `20000000000000003${n}`) as [
	string, string, string, string, string, string,
];
const [DJ, CHAT] = ["300000000000000031", "300000000000000032"];
setGuildSetting(G, { roles: { [DJ]: ["dj"], [CHAT]: ["chat"] } });

const voice = new Map<string, { channelId: string | null }>();
const roles = new Map<string, string[]>();
const admins = new Set<string>();
const me = { voice: { channelId: null as string | null } };

const channel = (id: string, name: string, position: number, extra: object = {}) => ({
	id,
	name,
	position,
	type: ChannelType.GuildVoice,
	joinable: id !== LOCKED,
	isVoiceBased: () => true,
	get guild() {
		return guild;
	},
	get members() {
		return new Collection([...voice].filter(([, at]) => at.channelId === id).map(([user]) => [user, { user: { bot: false } }]));
	},
	// Only administrators see the secret one
	permissionsFor: (member: { id: string }) => ({ has: () => id !== SECRET || admins.has(member.id) }),
	...extra,
});
const channels = new Map(
	[
		channel(STUDIO, "Studio", 2),
		channel(LOUNGE, "Lounge", 1),
		channel(SECRET, "Secret", 3),
		channel(LOCKED, "Locked", 4),
		channel(STAGE, "Stage", 5, { type: ChannelType.GuildStageVoice }),
		channel(AFK, "Away", 6),
	].map((made) => [made.id, made]),
);
const memberOf = (id: string) => ({
	id,
	guild: { id: G },
	permissions: { has: (bit: bigint) => bit === PermissionFlagsBits.Administrator && admins.has(id) },
	roles: { cache: new Map((roles.get(id) ?? []).map((role) => [role, {}])) },
});
const guild = {
	id: G,
	name: "Here",
	preferredLocale: "en-US",
	afkChannelId: AFK,
	channels: { cache: channels },
	voiceStates: { cache: voice },
	members: { me, cache: new Map(), fetch: async (ask: string | { user: string }) => memberOf(typeof ask === "string" ? ask : ask.user) },
};
const client = {
	user: { id: "main", username: "Amhra" },
	guilds: { cache: new Map([[G, guild], [OTHER, { ...guild, id: OTHER, name: "Elsewhere", voiceStates: { cache: new Map() }, members: { me, cache: new Map(), fetch: async () => { throw new Error("Discord is down"); } } }]]), fetch: async (id: string) => client.guilds.cache.get(id) },
	player: new Map<string, CustomAudioPlayer>(),
} as unknown as CustomClient;

// ---- Bots that only keep track of where they are ----

interface Seat {
	guildId: string;
	channelId: string;
	connected: Promise<void>;
	helper: { botId: string } | null;
	disconnect: () => void;
	destroy: () => void;
}
let main: Seat | undefined;
let helper: Seat | undefined;
let voiceThere = true;
let helperFree = false;
let helperFails: Error | null = null;
let extra: CustomAudioPlayer[] = [];
let scheduled = false;
const blocked = new Set<string>();
let connects: Promise<void> = Promise.resolve();
const seat = (channelId: string, bot: string | null): Seat => ({
	guildId: G,
	channelId,
	connected: connects,
	helper: bot ? { botId: bot } : null,
	disconnect: () => {},
	destroy: () => {
		if (bot) helper = undefined;
		else main = undefined;
	},
});
const mainTo = (channelId: string) => {
	main = seat(channelId, null);
	me.voice.channelId = channelId;
	return main;
};
const player = (extra: object = {}) => ({ isPlaying: false, queue: [], ...extra, busy: "isPlaying" in extra && extra.isPlaying }) as unknown as CustomAudioPlayer;
/** The servers Discord says a signed-in member is in */
let memberOfServers = [G];
const spies = [
	spyOn(discordAuth, "getLinkedDiscordId").mockImplementation(async (id) => id.slice("web-".length)),
	spyOn(discordAuth, "getLinkedUserGuilds").mockImplementation(async () => memberOfServers.map((id) => ({ id })) as never),
	spyOn(native, "helperConnectionIn").mockImplementation((_guild, id) => (helper?.channelId === id ? (helper as never) : undefined)),
	spyOn(native, "getNativeConnection").mockImplementation(() => main as never),
	spyOn(native, "voiceReady").mockImplementation(() => voiceThere),
	spyOn(core, "joinVoice").mockImplementation((to) => mainTo(to.id) as never),
	spyOn(core, "getAudioPlayer").mockImplementation((_client, _guild, _channel, _language, option) => {
		if (!client.player.has(G) && option?.createPlayer !== false) client.player.set(G, player());
		return client.player.get(G) ?? null;
	}),
	spyOn(alwaysOn, "helperAvailable").mockImplementation(() => helperFree),
	spyOn(alwaysOn, "callHelper").mockImplementation(async (_client, to) => {
		if (helperFails) throw helperFails;
		helper = seat(to.id, "h1");
		return helper as never;
	}),
	spyOn(queues, "extraQueues").mockImplementation(() => extra),
	spyOn(schedule, "hasSchedule").mockImplementation(() => scheduled),
	spyOn(core, "destroyAudioPlayer").mockImplementation(() => client.player.delete(G)),
	spyOn(memberBlock, "memberBlockFor").mockImplementation((_guild, id) =>
		blocked.has(id) ? ({ block: { until: null }, scope: "server" } as never) : null,
	),
];
afterAll(() => {
	for (const spy of spies) spy.mockRestore();
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
	voice.clear();
	roles.clear();
	admins.clear();
	client.player.clear();
	main = helper = undefined;
	helperFree = false;
	helperFails = null;
	memberOfServers = [G];
	extra = [];
	scheduled = false;
	blocked.clear();
	connects = Promise.resolve();
	me.voice.channelId = null;
});

let people = 0;
/** A member signed in with their Discord linked; a new one each time, as roles are remembered for a minute. */
function member(at: string | null, role?: string) {
	const id = `u${++people}`;
	if (at) voice.set(id, { channelId: at });
	if (role) roles.set(id, [role]);
	return { id: `web-${id}`, type: "web", permission: Permission.User, guildScope: [] } as unknown as Account;
}
/** A /dashboard link this member made. */
function linkOf(account: Account) {
	const id = account.id.replace("web-", "link-");
	noteLinkOwner(id, account.id.slice("web-".length), Date.now() + 60_000);
	return { id, type: "anonymous", permission: Permission.User, guildScope: [G] } as unknown as Account;
}
function serverAdmin() {
	const account = member(null);
	admins.add(account.id.slice("web-".length));
	return account;
}
const to = (channelId: string, guildId = G) => ({ guildId, channelId });
const names = async (account: Account) => (await joinableFor(client, account)).map((at) => at.channelName);

describe("which channels", () => {
	test("the rule: theirs, or any they may enter with the right to", () => {
		expect(mayBring(null, LOUNGE, true)).toBe(false);
		expect(mayBring({ any: false, channelId: LOUNGE }, LOUNGE, false)).toBe(true);
		expect(mayBring({ any: false, channelId: null }, LOUNGE, true)).toBe(false);
		expect(mayBring({ any: true, channelId: null }, LOUNGE, true)).toBe(true);
		expect(mayBring({ any: true, channelId: null }, LOUNGE, false)).toBe(false);
	});
	test("a member gets their own, and none out of voice or for another role", async () => {
		expect(await joinableFor(client, member(STUDIO))).toEqual([
			{ guildId: G, guildName: "Here", channelId: STUDIO, channelName: "Studio", category: null, mine: true, people: 1 },
		]);
		expect(await names(member(null))).toEqual([]);
		expect(await names(member(null, CHAT))).toEqual([]);
	});
	test("a DJ gets theirs first, then those they and the bot can enter", async () => {
		expect(await names(member(STUDIO, DJ))).toEqual(["Studio", "Lounge"]);
	});
	test("they come as in Discord: without a category first, then category by category", async () => {
		const [top, low] = [{ id: "c1", name: "Top", position: 0 }, { id: "c2", name: "Low", position: 1 }];
		const moved = [[STUDIO, low, 0], [LOUNGE, top, 1]] as const;
		for (const [id, parent, position] of moved) Object.assign(channels.get(id)!, { parent, position });
		try {
			const listed = async () => (await joinableFor(client, member(null, DJ))).map((at) => [at.channelName, at.category?.name ?? null]);
			expect(await listed()).toEqual([["Lounge", "Top"], ["Studio", "Low"]]);
			Object.assign(channels.get(STUDIO)!, { parent: null });
			expect(await listed()).toEqual([["Studio", null], ["Lounge", "Top"]]);
		} finally {
			Object.assign(channels.get(STUDIO)!, { parent: undefined, position: 2 });
			Object.assign(channels.get(LOUNGE)!, { parent: undefined, position: 1 });
		}
	});
	test("a server admin also the hidden one; a channel with a bot is left out", async () => {
		mainTo(LOUNGE);
		helper = seat(STUDIO, "h1");
		expect(await names(serverAdmin())).toEqual(["Secret"]);
	});
	test("a server Discord can't tell about is left out, and the rest still listed", async () => {
		memberOfServers = [G, OTHER];
		expect(await names(member(STUDIO))).toEqual(["Studio"]);
	});
	test("the players list says whether a bot can come to theirs", async () => {
		const canJoin = async (at: string) => (await playersFor(client, member(at))).voice?.canJoin;
		expect(await canJoin(STUDIO)).toBe(true);
		expect(await canJoin(LOCKED)).toBe(false);
		expect(await canJoin(STAGE)).toBe(false);
		mainTo(STUDIO);
		expect(await canJoin(STUDIO)).toBe(false);
	});
});

describe("joining", () => {
	test("a free main bot comes, with a player", async () => {
		expect(await joinFor(client, member(STUDIO), to(STUDIO))).toEqual({ id: G });
		expect(main?.channelId).toBe(STUDIO);
		expect(client.player.has(G)).toBe(true);
	});
	test("a helper comes when the main bot is in another channel", async () => {
		mainTo(LOUNGE);
		client.player.set(G, player({ isPlaying: true }));
		helperFree = true;
		expect(await joinFor(client, member(STUDIO), to(STUDIO))).toEqual({ id: `${G}.h1` });
		expect(main?.channelId).toBe(LOUNGE);
	});
	test("with no helper, a main bot with music on stays, and an idle one comes", async () => {
		mainTo(LOUNGE);
		client.player.set(G, player({ isPlaying: true }));
		expect(await joinFor(client, member(STUDIO), to(STUDIO))).toEqual({ status: 409, error: "busy" });
		expect(main?.channelId).toBe(LOUNGE);
		client.player.set(G, player());
		expect(await joinFor(client, member(STUDIO), to(STUDIO))).toEqual({ id: G });
		expect(main?.channelId).toBe(STUDIO);
	});
	test("the bot already there is given, even while it plays", async () => {
		const seated = mainTo(STUDIO);
		client.player.set(G, player({ isPlaying: true }));
		expect(await joinFor(client, member(STUDIO), to(STUDIO))).toEqual({ id: G });
		expect(main).toBe(seated);
	});
	test("a bot that could not get in is a failure", async () => {
		connects = Promise.reject(new Error("no voice server"));
		connects.catch(() => {});
		expect(await joinFor(client, member(STUDIO), to(STUDIO))).toEqual({ status: 502, error: "failed" });
		// Nothing of it stays: the channel is offered again, and no empty player is listed
		expect(main).toBeUndefined();
		expect(client.player.has(G)).toBe(false);
		expect(await names(member(STUDIO))).toEqual(["Studio"]);
	});
	test("a failed join keeps a player that was there before", async () => {
		client.player.set(G, player());
		connects = Promise.reject(new Error("no voice server"));
		connects.catch(() => {});
		await joinFor(client, member(STUDIO), to(STUDIO));
		expect(client.player.has(G)).toBe(true);
	});
	test("a main bot with a mix on, a song scheduled or a pause stays", async () => {
		const busy = { status: 409, error: "busy" } as const;
		mainTo(LOUNGE);
		client.player.set(G, player());
		extra = [player({ isPlaying: true })];
		expect(await joinFor(client, member(STUDIO), to(STUDIO))).toEqual(busy);
		extra = [];
		scheduled = true;
		expect(await joinFor(client, member(STUDIO), to(STUDIO))).toEqual(busy);
		scheduled = false;
		client.player.set(G, player({ isPaused: true }));
		expect(await joinFor(client, member(STUDIO), to(STUDIO))).toEqual(busy);
		expect(main?.channelId).toBe(LOUNGE);
	});
	test("a main bot on its way elsewhere is left to it, and a helper comes", async () => {
		mainTo(LOUNGE);
		me.voice.channelId = null;
		expect(await joinFor(client, member(STUDIO), to(STUDIO))).toEqual({ status: 409, error: "busy" });
		helperFree = true;
		expect(await joinFor(client, member(STUDIO), to(STUDIO))).toEqual({ id: `${G}.h1` });
		expect(main?.channelId).toBe(LOUNGE);
	});
	test("a helper that could not get in is a failure, and none left is busy", async () => {
		mainTo(LOUNGE);
		helperFree = true;
		helperFails = new JoinRefused("timedOut");
		expect(await joinFor(client, member(STUDIO), to(STUDIO))).toEqual({ status: 502, error: "failed" });
		helperFails = new JoinRefused("noFreeBot");
		expect(await joinFor(client, member(STUDIO), to(STUDIO))).toEqual({ status: 409, error: "busy" });
	});
	test("refused: another channel, one a DJ can't enter, another server, one the bot can't enter", async () => {
		const other = { status: 403, error: "other-channel" };
		expect(await joinFor(client, member(STUDIO), to(LOUNGE))).toEqual(other as never);
		const missing = { status: 404, error: "no-channel" };
		// Hidden or not there: a DJ is told the same
		expect(await joinFor(client, member(null, DJ), to(SECRET))).toEqual(missing as never);
		expect(await joinFor(client, member(null, DJ), to("200000000000000099"))).toEqual(missing as never);
		expect(await joinFor(client, serverAdmin(), to(LOUNGE, OTHER))).toEqual(other as never);
		// Whether a channel exists is not for everyone to know
		expect(await joinFor(client, member(STUDIO), to("200000000000000099"))).toEqual(other as never);
		expect(await joinFor(client, serverAdmin(), to("200000000000000099"))).toEqual({ status: 404, error: "no-channel" });
		expect(await joinFor(client, member(LOCKED), to(LOCKED))).toEqual({ status: 409, error: "no-access" });
		expect(main).toBeUndefined();
	});
	test("without the voice program it says so, and nothing is left half joined", async () => {
		voiceThere = false;
		try {
			expect(await joinFor(client, member(LOUNGE), to(LOUNGE))).toEqual({ status: 503, error: "no-voice" });
			expect(main).toBeUndefined();
			expect(client.player.size).toBe(0);
		} finally {
			voiceThere = true;
		}
	});
	test("a /dashboard link brings one to its maker's channel, and nowhere else whoever made it", async () => {
		const other = { status: 403, error: "other-channel" } as const;
		for (const maker of [member(null), member(null, DJ), serverAdmin()]) {
			expect(await names(linkOf(maker))).toEqual([]);
			expect(await joinFor(client, linkOf(maker), to(LOUNGE))).toEqual(other);
			voice.set(maker.id.slice("web-".length), { channelId: STUDIO });
			expect(await names(linkOf(maker))).toEqual(["Studio"]);
			expect(await joinFor(client, linkOf(maker), to(LOUNGE))).toEqual(other);
			expect(main).toBeUndefined();
			expect(await joinFor(client, linkOf(maker), to(STUDIO))).toEqual({ id: G });
			main = undefined;
			me.voice.channelId = null;
			voice.clear();
		}
	});
	test("a channel hidden from a DJ is not offered, and is not there when asked for", async () => {
		const dj = member(null, DJ);
		expect(await names(dj)).not.toContain("Secret");
		expect(await joinFor(client, dj, to(SECRET))).toEqual({ status: 404, error: "no-channel" });
	});
	test("someone blocked from the bot can't send it, and is not offered to", async () => {
		const account = member(STUDIO);
		blocked.add(account.id.slice("web-".length));
		expect(await names(account)).toEqual([]);
		expect((await playersFor(client, account)).voice?.canJoin).toBe(false);
		expect(await joinFor(client, account, to(STUDIO))).toEqual({ status: 403, error: "blocked" });
	});
});

test("a malformed or signed-out request is turned away", async () => {
	const app = express();
	registerJoinRoutes(app, client);
	const server = await new Promise<Server>((resolve) => {
		const made = app.listen(0, () => resolve(made));
	});
	try {
		const res = await fetch(`http://localhost:${(server.address() as AddressInfo).port}/api/join`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(to(STUDIO)),
		});
		expect(res.status).toBe(401);
	} finally {
		server.close();
	}
});
