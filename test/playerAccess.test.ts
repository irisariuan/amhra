import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Account } from "@prisma/client";
import { PermissionFlagsBits } from "discord.js";
import express from "express";
import { CustomAudioPlayer, type CustomClient } from "../lib/custom";
import { noteLinkOwner, useDashboardLinkFile } from "../lib/dashboardLinkOwner";
import { Permission } from "../lib/db/permission";
import { helperPlayers } from "../lib/fleet/players";
import { recentLog } from "../lib/log/logger";
import { setGuildSetting, useGuildSettingFile } from "../lib/guildSetting";
import { Language } from "../lib/interaction";
import { SongEditType } from "../lib/server/event";
import { mayOpen, parsePlayerId, playerId } from "../lib/server/playerPlan";
import { SongEditRequestSchema } from "../lib/server/schema";
import { handleSongInterruption, isDragging } from "../lib/server/songEdit";
import * as native from "../lib/voice/native";
import { useSongInfoFile } from "../lib/songInfo";
import { addSchedule, clearSchedules, publicSchedules } from "../lib/voice/schedule";

/** Which players the dashboard opens: the one in your voice channel, and the rest with the right to. */

const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const { canOpenPlayer, checkPlayerMiddleware, hidesFrom, playersFor, requestedPlayer } = await import("../lib/server/playerAccess");
const { playerData, playerDataFor } = await import("../lib/server/stream");
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

const dir = mkdtempSync(join(tmpdir(), "player-access-"));
useGuildSettingFile(join(dir, "guilds.json"));
useDashboardLinkFile(join(dir, "links.json"));

const G = "111111111111111121";
const OTHER = "111111111111111122";
const [LOUNGE, STUDIO, EMPTY] = ["200000000000000021", "200000000000000022", "200000000000000023"];
const [DJ, PLAYERS, CHAT] = ["300000000000000021", "300000000000000022", "300000000000000023"];
const KEY = `${G}/h1`;
setGuildSetting(G, { roles: { [DJ]: ["dj"], [PLAYERS]: ["players"], [CHAT]: ["chat"] } });

const voice = new Map<string, { channelId: string | null }>();
const roles = new Map<string, string[]>();
const admins = new Set<string>();
/** Who can't see which channel: "<user> <channel>" */
const hidden = new Set<string>();
const channelNames = new Map(
	[LOUNGE, STUDIO, EMPTY].map((id, i) => [id, { name: ["Lounge", "Studio", "Empty"][i], permissionsFor: (who: { id?: string }) => ({ has: () => !hidden.has(`${who.id} ${id}`) }) }]),
);
/** What Discord answers when asked for a member, and how often it was */
const gone = new Set<string>();
let discordDown = false;
let asked = 0;
const memberOf = (id: string) => ({
	id,
	guild: { id: G },
	permissions: { has: (bit: bigint) => bit === PermissionFlagsBits.Administrator && admins.has(id) },
	roles: { cache: new Map((roles.get(id) ?? []).map((role) => [role, {}])) },
});
const guildOf = (id: string) => ({
	id,
	name: id === G ? "Here" : "Elsewhere",
	channels: { cache: channelNames },
	voiceStates: { cache: id === G ? voice : new Map() },
	roles: { everyone: {} },
	members: {
		me: { voice: { channelId: LOUNGE } },
		// The bot's own copy, which nothing tells of changes
		cache: { get: (user: string) => ({ ...memberOf(user), roles: { cache: new Map([[DJ, {}]]) } }) },
		fetch: async ({ user, force }: { user: string; force?: boolean }) => {
			asked++;
			if (!force) throw new Error("answered from the bot's own copy");
			if (discordDown) throw new Error("Discord is down");
			if (gone.has(user)) throw Object.assign(new Error("Unknown Member"), { code: 10007 });
			return memberOf(user);
		},
	},
});
const guilds = new Map([G, OTHER].map((id) => [id, guildOf(id)]));
const client = {
	user: { id: "main", username: "Amhra", displayAvatarURL: () => "https://cdn.example/amhra.png" },
	guilds: { cache: guilds, fetch: async (id: string) => guilds.get(id) },
	player: new Map<string, CustomAudioPlayer>(),
} as unknown as CustomClient;

let seat: { key: string; guildId: string; channelId: string; helper: { botId: string }; destroy: () => void } | undefined;
const spies = [
	spyOn(native, "connectionByKey").mockImplementation((key) => (key === KEY ? (seat as never) : undefined)),
	spyOn(native, "helperConnections").mockImplementation(() => (seat ? [seat as never] : [])),
];
afterAll(() => {
	for (const spy of spies) spy.mockRestore();
	clearSchedules(KEY);
	clearSchedules(G);
	helperPlayers.delete(KEY);
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
	voice.clear();
	roles.clear();
	admins.clear();
	gone.clear();
	hidden.clear();
	discordDown = false;
	asked = 0;
	let left = false;
	seat = {
		key: KEY,
		guildId: G,
		channelId: STUDIO,
		helper: { botId: "h1" },
		destroy: () => {
			if (!left) helperPlayers.delete(KEY);
			left = true;
		},
	};
	client.player.clear();
	client.player.set(G, new CustomAudioPlayer(G));
	client.player.set(OTHER, new CustomAudioPlayer(OTHER));
	helperPlayers.set(KEY, new CustomAudioPlayer(G, null, {}, 1, { botId: "h1" } as never));
});

/** Whoever a /dashboard link was made for; web accounts differ only in how their Discord id is found. */
function visitor(discordId: string | null) {
	const id = `link-${discordId ?? "unknown"}`;
	if (discordId) noteLinkOwner(id, discordId, Date.now() + 60_000);
	return { id, type: "anonymous", permission: Permission.User, guildScope: [G] } as unknown as Account;
}
const main = { guildId: G };
const helper = { guildId: G, helperId: "h1" };
const opens = async (account: Account) => [await canOpenPlayer(client, account, main), await canOpenPlayer(client, account, helper)];

describe("player ids", () => {
	test("read back as written, and nothing else", () => {
		for (const ref of [main, helper]) expect(parsePlayerId(playerId(ref))).toEqual(ref);
		for (const bad of [undefined, 1, "", "abc", `${G}.`, `${G}/h1`, `${G}.a.b`, `${G}.a,b`]) expect(parsePlayerId(bad)).toBeNull();
	});
	test("a bot in no channel is nobody's, even to someone in none", () => {
		expect(mayOpen({ any: false, channelId: null }, main, null)).toBe(false);
	});
});

describe("who may open which", () => {
	test("a member: only the one in their channel, and none out of voice", async () => {
		expect(await opens(visitor("m1"))).toEqual([false, false]);
		voice.set("m1", { channelId: LOUNGE });
		expect(await opens(visitor("m1"))).toEqual([true, false]);
		voice.set("m1", { channelId: STUDIO });
		expect(await opens(visitor("m1"))).toEqual([false, true]);
		voice.set("m1", { channelId: EMPTY });
		expect(await opens(visitor("m1"))).toEqual([false, false]);
	});
	test("DJs, roles given it and admins: every one in the server; other flags do not count", async () => {
		roles.set("dj", [DJ]);
		roles.set("chosen", [PLAYERS]);
		roles.set("chat", [CHAT]);
		admins.add("boss");
		for (const id of ["dj", "chosen", "boss"]) expect(await opens(visitor(id))).toEqual([true, true]);
		expect(await opens(visitor("chat"))).toEqual([false, false]);
	});
	test("a DJ: none in a channel hidden from them, unless they are in it", async () => {
		roles.set("dj-out", [DJ]);
		hidden.add(`dj-out ${STUDIO}`);
		expect(await opens(visitor("dj-out"))).toEqual([true, false]);
		expect((await playersFor(client, visitor("dj-out"))).content.map((player) => player.id)).toEqual([G]);
		voice.set("dj-out", { channelId: STUDIO });
		expect(await opens(visitor("dj-out"))).toEqual([true, true]);
	});
	test("not a DJ who lost the role or left, whatever the bot remembers", async () => {
		expect(await opens(visitor("was-dj"))).toEqual([false, false]);
		gone.add("left-dj");
		roles.set("left-dj", [DJ]);
		expect(await opens(visitor("left-dj"))).toEqual([false, false]);
		// Both players, one question to Discord each
		expect(asked).toBe(2);
	});
	test("with Discord down: their own still opens, the rest and the list are no answer", async () => {
		discordDown = true;
		voice.set("m-down", { channelId: STUDIO });
		expect(await canOpenPlayer(client, visitor("m-down"), helper)).toBe(true);
		await expect(canOpenPlayer(client, visitor("m-down"), main)).rejects.toThrow("Discord is down");
		await expect(playersFor(client, visitor("m-down"))).rejects.toThrow("Discord is down");
	});
	test("never another server's", async () => {
		admins.add("boss");
		expect(await canOpenPlayer(client, visitor("boss"), { guildId: OTHER })).toBe(false);
	});
	test("an old link, made for nobody known: the main bot's", async () => {
		expect(await opens(visitor(null))).toEqual([true, false]);
	});
});

describe("the list", () => {
	test("a member's own, marked, with where it is", async () => {
		voice.set("m1", { channelId: STUDIO });
		const list = await playersFor(client, visitor("m1"));
		expect(list).toMatchObject({ linked: true, voice: { guildName: "Here", channelName: "Studio" } });
		expect(list.content).toEqual([
			expect.objectContaining({ id: `${G}.h1`, guildId: G, guildName: "Here", channelName: "Studio", helperId: "h1", mine: true }),
		]);
	});
	test("a DJ's own first, then the rest", async () => {
		roles.set("dj", [DJ]);
		voice.set("dj", { channelId: STUDIO });
		const { content } = await playersFor(client, visitor("dj"));
		expect(content.map((player) => [player.id, player.mine])).toEqual([[`${G}.h1`, true], [G, false]]);
	});
	test("nobody's when in a channel without a bot, which it names", async () => {
		voice.set("m1", { channelId: EMPTY });
		expect(await playersFor(client, visitor("m1"))).toEqual({
			content: [],
			linked: true,
			voice: { guildName: "Here", channelName: "Empty", guildId: G, channelId: EMPTY, canJoin: false },
		});
	});
});

describe("a helper's player", () => {
	const edit = (detail: object) =>
		handleSongInterruption(client, SongEditRequestSchema.parse({ guildId: G, helperId: "h1", ...detail }));

	test("is what an edit naming it changes, not the main bot's", async () => {
		expect(await edit({ action: SongEditType.SetVolume, detail: { volume: 0.4 } })).toBe(200);
		expect(helperPlayers.get(KEY)?.volume).toBe(0.4);
		expect(client.player.get(G)?.volume).toBe(1);
	});
	test("a volume being dragged is set at once, and only where it is let go is logged", async () => {
		const lines = () => recentLog().filter((entry) => entry.guildId === G && entry.message.includes("changed the volume")).reduce((all, entry) => all + (entry.count ?? 1), 0);
		const before = lines();
		for (const volume of [0.9, 0.7, 0.5]) {
			expect(await edit({ action: SongEditType.SetVolume, detail: { volume, dragging: true } })).toBe(200);
			expect(helperPlayers.get(KEY)?.volume).toBe(volume);
		}
		expect(lines()).toBe(before);
		expect(await edit({ action: SongEditType.SetVolume, detail: { volume: 0.5 } })).toBe(200);
		expect(lines()).toBe(before + 1);
	});
	test("a queue counts as dragged only when its volume is all that changes", () => {
		const dragged = (detail: object) =>
			isDragging(SongEditRequestSchema.parse({ guildId: G, action: SongEditType.SetMixTrack, detail: { track: "1", dragging: true, ...detail } }));
		expect(dragged({ volume: 0.5 })).toBe(true);
		expect(dragged({ volume: 0.5, dragging: false })).toBe(false);
		expect(dragged({})).toBe(false);
		for (const more of [{ paused: true }, { gapMs: 1000 }, { loop: true }]) {
			expect(dragged({ volume: 0.5, ...more })).toBe(false);
			expect(dragged(more)).toBe(false);
		}
	});
	test("quitting sends only the helper out", async () => {
		expect(await edit({ action: SongEditType.Quit })).toBe(200);
		expect(helperPlayers.has(KEY)).toBe(false);
		expect(client.player.has(G)).toBe(true);
	});
	test("an edit after it left does nothing to the main bot", async () => {
		helperPlayers.delete(KEY);
		expect(await edit({ action: SongEditType.SetVolume, detail: { volume: 0.4 } })).toBe(400);
		expect(client.player.get(G)?.volume).toBe(1);
	});
	test("comes with its own schedules, and the main bot beside it", () => {
		const entry = { guildId: G, url: "https://www.youtube.com/watch?v=aaaaaaaaaaa", title: "Later", at: Date.now() + 3_600_000, premiere: false, channelId: null, createdBy: "me", language: Language.English, queue: 1 };
		addSchedule({ ...entry, voiceKey: KEY });
		expect(playerData(client, helper)).toMatchObject({
			schedules: [{ title: "Later" }],
			helpers: [{ playerId: G, name: "Amhra", avatarUrl: "https://cdn.example/amhra.png", channelName: "Lounge" }],
		});
		expect(playerData(client, main)).toMatchObject({ schedules: [], helpers: [{ playerId: `${G}.h1`, channelName: "Studio" }] });
		expect(publicSchedules(G)).toEqual([]);
	});
	test("says what is known of the song that plays next", () => {
		const file = join(dir, "songs.json");
		const info = { recording: "r", title: "Next One", artist: "Someone", mainArtist: "Someone", artistId: "a", album: "Album", albumId: "g" };
		const kept = (value: unknown) => ({ at: Date.now(), value });
		writeFileSync(file, JSON.stringify({ reader: 2, songs: { bbbbbbbbbbb: kept(info) }, genres: { a: kept([]) }, covers: { g: kept(true) } }));
		useSongInfoFile(file);
		const player = client.player.get(G)!;
		try {
			expect(playerData(client, main)?.nextSongInfo).toBeNull();
			player.queue = [{ url: "https://www.youtube.com/watch?v=bbbbbbbbbbb", repeating: false }];
			expect(playerData(client, main)?.nextSongInfo).toMatchObject({ title: "Next One", coverId: "g" });
			expect(playerData(client, helper)?.nextSongInfo).toBeNull();
		} finally {
			player.queue = [];
			useSongInfoFile(join(dir, "none.json"));
		}
	});
	test("a bot beside it in a channel hidden from someone is left out for them", async () => {
		hidden.add(`m-out ${STUDIO}`);
		const beside = async (id: string) =>
			playerDataFor(playerData(client, main), G, await hidesFrom(client, visitor(id), [G]))?.helpers.map((bot) => bot.channelName);
		expect(await beside("m-out")).toEqual([]);
		expect(await beside("m-in")).toEqual(["Studio"]);
	});
});

describe("the check in front of the routes", () => {
	test("reads the player from the path or the body, and says why it refuses", async () => {
		voice.set("m1", { channelId: STUDIO });
		const app = express();
		app.use(express.json(), (_req, res, next) => {
			res.locals.account = visitor("m1");
			next();
		});
		app.get("/get/:playerId", checkPlayerMiddleware(client), (_req, res) => void res.json(requestedPlayer(res)));
		app.post("/edit", checkPlayerMiddleware(client), (_req, res) => void res.json(requestedPlayer(res)));
		const server = await new Promise<Server>((resolve) => {
			const made = app.listen(0, () => resolve(made));
		});
		const base = `http://localhost:${(server.address() as AddressInfo).port}`;
		const post = (body: object) =>
			fetch(`${base}/edit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		try {
			expect(await (await fetch(`${base}/get/${G}.h1`)).json()).toEqual(helper);
			expect(await (await post({ guildId: G, helperId: "h1" })).json()).toEqual(helper);
			const refused = await post({ guildId: G });
			expect(refused.status).toBe(403);
			expect(await refused.json()).toEqual({ error: "other-channel" });
			expect((await fetch(`${base}/get/nonsense`)).status).toBe(400);
			expect((await post({ guildId: G, helperId: { a: 1 } })).status).toBe(400);
			// A helper's id where the server's belongs would be stored as the server's
			expect((await post({ guildId: `${G}.h1` })).status).toBe(400);
		} finally {
			server.close();
		}
	});
});
