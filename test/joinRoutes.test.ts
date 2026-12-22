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
import * as native from "../lib/voice/native";

/** Sending a bot into voice from the dashboard: who may, where to, and which bot goes. */

const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const { joinableFor, joinFor, registerJoinRoutes } = await import("../lib/server/joinRoutes");
const { playersFor } = await import("../lib/server/playerAccess");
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
	guilds: { cache: new Map([[G, guild], [OTHER, { ...guild, id: OTHER, name: "Elsewhere", voiceStates: { cache: new Map() } }]]) },
	player: new Map<string, CustomAudioPlayer>(),
} as unknown as CustomClient;

// ---- Bots that only keep track of where they are ----

interface Seat {
	guildId: string;
	channelId: string;
	connected: Promise<void>;
	helper: { botId: string } | null;
	subscribe: () => void;
	destroy: () => void;
}
let main: Seat | undefined;
let helper: Seat | undefined;
let helperFree = false;
let connects: Promise<void> = Promise.resolve();
const seat = (channelId: string, bot: string | null): Seat => ({
	guildId: G,
	channelId,
	connected: connects,
	helper: bot ? { botId: bot } : null,
	subscribe: () => {},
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
const player = (extra: object = {}) => ({ isPlaying: false, queue: [], ...extra }) as unknown as CustomAudioPlayer;
const spies = [
	spyOn(native, "helperConnectionIn").mockImplementation((_guild, id) => (helper?.channelId === id ? (helper as never) : undefined)),
	spyOn(native, "getNativeConnection").mockImplementation(() => main as never),
	spyOn(core, "joinVoice").mockImplementation((to) => mainTo(to.id) as never),
	spyOn(core, "getAudioPlayer").mockImplementation((_client, _guild, _channel, _language, option) => {
		if (!client.player.has(G) && option?.createPlayer !== false) client.player.set(G, player());
		return client.player.get(G) ?? null;
	}),
	spyOn(alwaysOn, "helperAvailable").mockImplementation(() => helperFree),
	spyOn(alwaysOn, "callHelper").mockImplementation(async (_client, to) => {
		helper = seat(to.id, "h1");
		return helper as never;
	}),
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
	connects = Promise.resolve();
	me.voice.channelId = null;
});

let people = 0;
/** A member with a /dashboard link; a new one each time, as roles are remembered for a minute. */
function member(at: string | null, role?: string) {
	const id = `u${++people}`;
	noteLinkOwner(`link-${id}`, id, Date.now() + 60_000);
	if (at) voice.set(id, { channelId: at });
	if (role) roles.set(id, [role]);
	return { id: `link-${id}`, type: "anonymous", permission: Permission.User, guildScope: [G] } as unknown as Account;
}
function serverAdmin() {
	const account = member(null);
	admins.add(account.id.slice("link-".length));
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
			{ guildId: G, guildName: "Here", channelId: STUDIO, channelName: "Studio", mine: true, people: 1 },
		]);
		expect(await names(member(null))).toEqual([]);
		expect(await names(member(null, CHAT))).toEqual([]);
	});
	test("a DJ gets theirs first, then those they and the bot can enter", async () => {
		expect(await names(member(STUDIO, DJ))).toEqual(["Studio", "Lounge"]);
	});
	test("a server admin also the hidden one; a channel with a bot is left out", async () => {
		mainTo(LOUNGE);
		helper = seat(STUDIO, "h1");
		expect(await names(serverAdmin())).toEqual(["Secret"]);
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
	});
	test("refused: another channel, one a DJ can't enter, another server, one the bot can't enter", async () => {
		const other = { status: 403, error: "other-channel" };
		expect(await joinFor(client, member(STUDIO), to(LOUNGE))).toEqual(other as never);
		expect(await joinFor(client, member(null, DJ), to(SECRET))).toEqual(other as never);
		expect(await joinFor(client, serverAdmin(), to(LOUNGE, OTHER))).toEqual(other as never);
		// Whether a channel exists is not for everyone to know
		expect(await joinFor(client, member(STUDIO), to("200000000000000099"))).toEqual(other as never);
		expect(await joinFor(client, serverAdmin(), to("200000000000000099"))).toEqual({ status: 404, error: "no-channel" });
		expect(await joinFor(client, member(LOCKED), to(LOCKED))).toEqual({ status: 409, error: "no-access" });
		expect(main).toBeUndefined();
	});
	test("someone blocked from the bot can't send it", async () => {
		const account = member(STUDIO);
		const { setMemberBlock } = await blocks();
		setMemberBlock(account.id.slice("link-".length));
		expect(await joinFor(client, account, to(STUDIO))).toEqual({ status: 403, error: "blocked" });
	});
});

/** Blocks as lib/memberBlock.ts keeps them. */
async function blocks() {
	const memberBlock = await import("../lib/memberBlock");
	return {
		setMemberBlock: (userId: string) =>
			spies.push(
				spyOn(memberBlock, "memberBlockFor").mockImplementation((_guild, id) =>
					id === userId ? ({ block: { until: null }, scope: "server" } as never) : null,
				) as never,
			),
	};
}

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
