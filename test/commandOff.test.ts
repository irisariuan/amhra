import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GuildMember, PermissionFlagsBits } from "discord.js";
import { commandOffIn, offLevel, setOff, useCommandsOffFile } from "../lib/commandOff";
import {
	ALWAYS_ALLOWED,
	COMMAND_GROUPS,
	commandsIn,
	MAX_OFF_ROLES,
	offFor,
	parseOff,
	parseTarget,
	withOff,
	type OffLevel,
} from "../lib/commandOffPlan";
import type { CustomAudioPlayer, CustomClient } from "../lib/custom";
import { GLOBAL_SERVER_ID, setGuildSetting, useGuildSettingFile } from "../lib/guildSetting";
import { Language } from "../lib/interaction";
import { flushModLog, readModLog, useModLogDir } from "../lib/modLog";
import { addBlock, levelBlocks, memberBlockFor, useMemberBlockFile } from "../lib/memberBlock";
import { checkBlockRequest } from "../lib/moderationPlan";
import { commandRefusal, mayPress } from "../lib/moderation";
import { SongEditType } from "../lib/server/event";
import type { SongEditRequest } from "../lib/server/schema";

/** Commands turned off for others: the rules, where they hold, and who may set them. */

const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const { commandsFor, handleSongInterruption } = await import("../lib/server/songEdit");
const { dashboardMember, registerModerationRoutes } = await import("../lib/server/moderationRoutes");
const { registerCommandOffRoutes } = await import("../lib/server/commandOffRoutes");
const { Permission } = await import("../lib/db/permission");
const express = (await import("express")).default;
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

// Who the account asking is linked to, without a database
let linked = "";
const discord = await import("../lib/auth/discord");
const link = spyOn(discord, "getLinkedDiscordId").mockImplementation(async () => linked);

const dir = mkdtempSync(join(tmpdir(), "command-off-"));
useModLogDir(join(dir, "modLog"));
afterAll(() => {
	link.mockRestore();
	flushModLog();
	rmSync(dir, { recursive: true, force: true });
});

const G = "111111111111111171";
const [DJ, LEAD, BOSS] = ["300000000000000071", "300000000000000072", "300000000000000073"];
const [BOB, ANN, CAT] = ["400000000000000071", "400000000000000072", "400000000000000073"];
let file = 0;
beforeEach(() => {
	useCommandsOffFile(join(dir, `off-${file++}.json`));
	useMemberBlockFile(join(dir, `blocks-${file}.json`));
	useGuildSettingFile(join(dir, "guilds.json"));
	setGuildSetting(G, { roles: { [LEAD]: ["commands"], [DJ]: ["dj"] } });
});

/** Block someone from some commands, or, with none named, from the bot. */
const block = (level: string, userId: string, commands?: string[], until: number | null = null) =>
	addBlock(level, { userId, until, ...(commands ? { commands } : {}) }, { by: "Ann" });

const member = (id: string, roles: string[] = [], admin = false) =>
	({
		id,
		guild: { id: G },
		user: { username: id === BOB ? "bob" : "ann" },
		permissions: { has: (bit: bigint | string) => admin && (bit === PermissionFlagsBits.Administrator || bit === "Administrator") },
		roles: { cache: new Map(roles.map((role) => [role, {}])) },
	}) as unknown as GuildMember;

describe("the groups", () => {
	test("hold every slash command once, but for those always allowed", async () => {
		const folder = join(import.meta.dir, "../commands/slash");
		const names: string[] = [];
		for (const name of readdirSync(folder)) names.push((await import(join(folder, name))).default.data.name);
		const grouped: string[] = Object.values(COMMAND_GROUPS).flat();
		expect([...grouped, ...ALWAYS_ALLOWED].sort()).toEqual(names.sort());
	});
});

describe("lists of what is off", () => {
	test("take commands and groups; a group covers its own commands", () => {
		expect(parseOff(["skip", "play"])).toEqual(["play", "skip"]);
		expect(parseOff(["skip", "group:playback", "play", "play"])).toEqual(["play", "group:playback"]);
		expect(parseOff([])).toEqual([]);
	});
	test("refuse anything else, and what is always allowed", () => {
		for (const bad of ["skip", ["nope"], ["privacy"], ["version"], [1], ["group:nope"], null]) expect(parseOff(bad)).toBeNull();
	});
	test("are written out as commands", () => {
		expect(commandsIn(["play", "group:queue"])).toEqual(["play", ...COMMAND_GROUPS.queue]);
	});
	test("targets", () => {
		expect(parseTarget({ kind: "everyone", id: "x" })).toEqual({ kind: "everyone" });
		expect(parseTarget({ kind: "role", id: DJ })).toEqual({ kind: "role", id: DJ });
		for (const bad of [null, "everyone", { kind: "role" }, { kind: "role", id: "__proto__" }, { kind: "member", id: BOB }]) expect(parseTarget(bad)).toBeNull();
	});
});

describe("offFor", () => {
	const who = { roles: [DJ], exempt: false };
	const at = (server: OffLevel, global: OffLevel = {}) => ({ server, global });
	test("everything is allowed until turned off", () => expect(offFor("play", at({}), who)).toBeNull());
	test("for everyone, a role or by a block, by command or group", () => {
		expect(offFor("skip", at({ everyone: ["skip"] }), who)).toBe("server");
		expect(offFor("skip", at({ everyone: ["group:playback"] }), who)).toBe("server");
		expect(offFor("skip", at({ roles: { [DJ]: ["skip"] } }), who)).toBe("server");
		expect(offFor("skip", at({ roles: { [LEAD]: ["skip"] } }), who)).toBeNull();
		expect(offFor("skip", at({}), { ...who, blocks: { server: ["group:playback"] } })).toBe("server");
		expect(offFor("skip", at({}), { ...who, blocks: { global: ["skip"] } })).toBe("global");
		expect(offFor("play", at({}), { ...who, blocks: { server: ["skip"] } })).toBeNull();
		expect(offFor("play", at({ everyone: ["group:playback"] }), who)).toBeNull();
	});
	test("a server's choices do not hold those who may make them; every server's do", () => {
		const exempt = { ...who, exempt: true };
		expect(offFor("skip", at({ everyone: ["skip"] }), exempt)).toBeNull();
		expect(offFor("skip", at({}, { everyone: ["skip"] }), exempt)).toBe("global");
	});
	test("/privacy and /version always work", () => {
		expect(offFor("privacy", at({ everyone: ["privacy"] }), who)).toBeNull();
	});
});

describe("withOff", () => {
	test("replaces one target's list and leaves the rest; an empty one takes it out", () => {
		const level: OffLevel = { everyone: ["skip"], roles: { [DJ]: ["play"] } };
		const next = withOff(level, { kind: "role", id: LEAD }, ["stop"])!;
		expect(next).toEqual({ ...level, roles: { [DJ]: ["play"], [LEAD]: ["stop"] } });
		expect(withOff(next, { kind: "role", id: LEAD }, [])).toEqual(level);
		expect(withOff(level, { kind: "everyone" }, [])).toEqual({ roles: { [DJ]: ["play"] } });
		expect(withOff(level, { kind: "role", id: DJ }, [])).toEqual({ everyone: ["skip"] });
	});
	test("is full at the limit, but can still be changed and cleared", () => {
		const roles = Object.fromEntries(Array.from({ length: MAX_OFF_ROLES }, (_, n) => [`${10000 + n}`, ["skip"]]));
		expect(withOff({ roles }, { kind: "role", id: DJ }, ["skip"])).toBeNull();
		expect(withOff({ roles }, { kind: "role", id: "10000" }, ["play"])).not.toBeNull();
		expect(withOff({ roles }, { kind: "role", id: "10000" }, [])).not.toBeNull();
	});
});

describe("using a command", () => {
	const refusal = (who: GuildMember | null, command = "skip") => commandRefusal(G, BOB, command, Language.English, null, who);
	test("is refused where it is off, with the command named", () => {
		setOff(G, { kind: "role", id: DJ }, ["group:playback"]);
		expect(refusal(member(BOB, [DJ]))).toContain("/skip");
		expect(refusal(member(BOB))).toBeNull();
		expect(refusal(member(BOB, [DJ]), "play")).toBeNull();
		expect(refusal(member(BOB, [DJ]), "mention")).toBeNull();
	});
	test("does not hold administrators or the commands flag", () => {
		setOff(G, { kind: "everyone" }, ["skip"]);
		expect(refusal(member(BOB, [DJ]))).not.toBeNull();
		// Not to hand as a member: still held to what is off for everyone
		expect(refusal(null)).not.toBeNull();
		expect(refusal(member(BOB, [LEAD]))).toBeNull();
		expect(refusal(member(BOB, [], true))).toBeNull();
	});
	test("off in every server is off in direct messages too", () => {
		setOff(GLOBAL_SERVER_ID, { kind: "everyone" }, ["lyrics"]);
		expect(commandRefusal(null, BOB, "lyrics", Language.English, null, null)).toContain("/lyrics");
		expect(commandOffIn(G, "lyrics", { roles: [], exempt: true })).toBe("global");
	});
	test("a button that does the same is refused to them alone", () => {
		block(G, BOB, ["skip"]);
		const said: string[] = [];
		const press = (id: string) =>
			({
				guildId: G,
				guild: { members: { cache: new Map([[id, member(id)]]) } },
				user: { id },
				reply: async ({ content }: { content: string }) => said.push(content),
			}) as never;
		expect(mayPress("skip", Language.English)(press(BOB))).toBe(false);
		expect(said).toHaveLength(1);
		expect(mayPress("skip", Language.English)(press(ANN))).toBe(true);
		expect(said).toHaveLength(1);
		// Blocked from the whole bot is no less
		block(G, BOB);
		expect(mayPress("skip", Language.English)(press(BOB))).toBe(false);
	});
});

describe("a broken file", () => {
	test("turns nothing off, and is not written over", () => {
		for (const [n, text] of ['{ "x": ', "null", JSON.stringify({ [G]: { everyone: { skip: true } } })].entries()) {
			const path = join(dir, `broken-${n}.json`);
			writeFileSync(path, text);
			useCommandsOffFile(path);
			expect(commandRefusal(G, BOB, "skip", Language.English, null, member(BOB))).toBeNull();
			expect(() => setOff(G, { kind: "everyone" }, ["play"])).toThrow();
			expect(readFileSync(path, "utf8")).toBe(text);
		}
	});
});

describe("a block from some commands", () => {
	const refusal = (command: string, who: GuildMember | null = member(BOB)) => commandRefusal(G, BOB, command, Language.English, null, who);
	test("holds for those alone, says until when, and ends by itself", () => {
		block(G, BOB, ["group:playback"], Date.now() + 60_000);
		expect(memberBlockFor(G, BOB)).toBeNull();
		expect(refusal("skip")).toMatch(/blocked from `\/skip` in this server .*<t:\d+:R>/);
		expect(refusal("skip", null)).not.toBeNull();
		expect(refusal("play")).toBeNull();
		expect(refusal("skip", member(BOB, [LEAD]))).toBeNull();
		block(G, BOB, ["skip"], Date.now() - 1);
		expect(refusal("skip")).toBeNull();
	});
	test("in every server holds administrators too", () => {
		block(GLOBAL_SERVER_ID, BOB, ["skip"]);
		expect(refusal("skip", member(BOB, [], true))).not.toBeNull();
		expect(commandRefusal(null, BOB, "skip", Language.English, null, null)).not.toBeNull();
	});
	test("one kept from before names no commands, and still keeps them from everything", () => {
		block(G, BOB);
		expect(memberBlockFor(G, BOB)?.scope).toBe("server");
		expect(refusal("play")).not.toBeNull();
		expect(refusal("mention")).not.toBeNull();
		expect(refusal("privacy")).toBeNull();
	});
	test("requests name commands and groups there are, or none for all of the bot", () => {
		const ask = (commands: unknown) => checkBlockRequest({ userId: BOB, commands }, 0);
		expect(ask(["skip", "group:playback"])).toEqual({ userId: BOB, until: null, commands: ["group:playback"] });
		for (const all of [undefined, null]) expect(ask(all)).toEqual({ userId: BOB, until: null });
		for (const bad of [[], ["nope"], "skip", ["privacy"]]) expect(ask(bad)).toEqual({ error: "bad-commands" });
	});
});

describe("the dashboard's player", () => {
	const ask = (action: SongEditType, detail?: object) => ({ action, guildId: G, detail }) as unknown as SongEditRequest;
	test("each action goes by the command that does the same", () => {
		expect(commandsFor(ask(SongEditType.Quit))).toEqual(["disconnect"]);
		expect(commandsFor(ask(SongEditType.AddMixSong, { track: "1" }))).toEqual(["play"]);
		expect(commandsFor(ask(SongEditType.AddMixSong, {}))).toEqual(["mix"]);
		expect(commandsFor(ask(SongEditType.SkipMixTrack, { track: "1" }))).toEqual(["skip"]);
		expect(commandsFor(ask(SongEditType.SkipMixTrack, { track: "2" }))).toEqual(["mix"]);
		expect(commandsFor(ask(SongEditType.SetMixTrack, { track: "1", loop: true, paused: false }))).toEqual(["loop", "resume"]);
		expect(commandsFor(ask(SongEditType.MoveMixSong, { from: { track: null }, to: { track: "1" } }))).toEqual([]);
		expect(commandsFor(ask(SongEditType.MoveMixSong, { from: { track: "1" }, to: { track: "new" } }))).toEqual(["mix"]);
		expect(commandsFor(ask(SongEditType.SetCrossfade, {}))).toEqual([]);
	});
	test("goes by the roles Discord has now, or the last known ones when it can't say", async () => {
		setOff(G, { kind: "role", id: DJ }, ["skip"]);
		const at = async (id: string, now: () => Promise<GuildMember>) => {
			linked = id;
			const members = { cache: new Map([[id, member(id)]]), fetch: now };
			const client = { guilds: { cache: new Map([[G, { members }]]) } } as unknown as CustomClient;
			return dashboardMember(client, { id: "web", type: "web", permission: Permission.User } as never, G);
		};
		const fresh = await at("400000000000000081", async () => member("400000000000000081", [DJ]));
		expect([fresh.off("skip"), fresh.off("play")]).toEqual([true, false]);
		const down = await at("400000000000000082", () => Promise.reject(new Error("down")));
		expect(down.off("skip")).toBe(false);
	});
	test("knows a command for every action but the crossfade and the whole queue", () => {
		const detail = { track: "2", from: { track: "2" }, to: { track: "2" }, volume: 1 };
		const none = Object.values(SongEditType).filter((action) => !commandsFor(ask(action, detail)).length);
		expect(none.sort()).toEqual([SongEditType.SetCrossfade, SongEditType.SetQueue].sort());
	});
	test("refuses what is off, and lets a reorder through but no songs in or out", async () => {
		const song = (url: string) => ({ url, repeating: false });
		const player = { queue: [song("a"), song("b")], currentLanguage: Language.English } as unknown as CustomAudioPlayer;
		const client = { player: new Map([[G, player]]) } as unknown as CustomClient;
		const who = (...off: string[]) => ({ discordId: BOB, dj: true, blocked: false, off: (name: string) => off.includes(name), author: {} });
		const refused = { status: 403, error: "command-off" };
		const queue = (urls: string[], ...off: string[]) =>
			handleSongInterruption(client, ask(SongEditType.SetQueue, { queue: urls.map(song) }), who(...off));
		expect(await handleSongInterruption(client, ask(SongEditType.Skip), who("skip"))).toEqual(refused as never);
		expect(await queue(["b"], "remove")).toEqual(refused as never);
		expect(await queue(["b", "a"], "remove", "play")).toBe(200);
		expect(await queue(["a", "b", "c"], "play")).toBe(200);
		expect(player.queue.map(({ url }) => url)).toEqual(["a", "b"]);
		expect(await queue(["b"])).toBe(200);
	});
});

describe("the routes", () => {
	const admin = member(ANN, [], true);
	const members = new Map([[ANN, admin], [BOB, member(BOB)], [CAT, member(CAT, [LEAD])]]);
	const role = (id: string, name: string, administrator = false) => ({ id, name, permissions: { has: () => administrator } });
	const client = {
		guilds: {
			cache: new Map([
				[G, {
					id: G,
					members: { cache: members, fetch: async (id: string) => members.get(id) ?? Promise.reject(new Error("gone")) },
					roles: { cache: new Map([role(DJ, "DJ"), role(LEAD, "Lead"), role(BOSS, "Boss", true)].map((made) => [made.id, made])) },
				}],
			]),
		},
		users: { fetch: async () => ({ username: "someone" }) },
	} as unknown as CustomClient;

	/**
	 * The routes with their sign-in passed over. `as` is the member asking, or
	 * "web" for a web admin with the Servers flag.
	 */
	async function call(as: string, method: string, body?: unknown, id = G, path = "commands", blockId?: string) {
		const routes = new Map<string, Function>();
		const app = Object.fromEntries(
			["get", "post", "delete"].map((verb) => [
				verb,
				(at: string, ...steps: Function[]) => routes.set(`${verb.toUpperCase()} ${at.split("/")[4]}`, steps.at(-1)!),
			]),
		);
		registerCommandOffRoutes(app as never, client);
		registerModerationRoutes(app as never, client);
		linked = as;
		const permission = as === "web" ? Permission.Servers : Permission.User;
		const server: Server = express()
			.use(express.json())
			.use((req, res) => {
				res.locals.account = { id: "acc-1", type: "web", displayName: "Ann", permission, guildScope: [] };
				(req as { params: object }).params = { id, blockId };
				return routes.get(`${req.method} ${path}`)!(req, res);
			})
			.listen(0);
		try {
			const answer = await fetch(`http://localhost:${(server.address() as AddressInfo).port}/`, {
				method,
				headers: { "content-type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
			return { status: answer.status, body: await answer.json().catch(() => null) };
		} finally {
			server.close();
		}
	}
	const post = (target: object, off: unknown, id = G) => call("web", "POST", { target, off }, id);

	test("keep a change, and show it", async () => {
		expect((await post({ kind: "role", id: DJ }, ["group:playback"])).status).toBe(200);
		const { body } = await call("web", "GET");
		expect(body.roles).toEqual({ [DJ]: ["group:playback"] });
		expect(body.groups[0]).toEqual({ id: "adding", commands: [...COMMAND_GROUPS.adding] });
		await post({ kind: "role", id: DJ }, []);
		for (const [at, kind] of ["commands_on", "commands_off"].entries()) {
			expect(readModLog(G)[at]).toMatchObject({ kind, by: "Ann" });
			expect(readModLog(G)[at]!.detail).toStartWith("@DJ: /pause /resume /skip");
		}
		expect(offLevel(G)).toEqual({});
	});
	test("are closed to someone without the right", async () => {
		expect((await call(BOB, "GET")).status).toBe(403);
		expect((await call(BOB, "POST", { target: { kind: "everyone" }, off: ["skip"] })).status).toBe(403);
		expect(offLevel(G)).toEqual({});
	});
	test("refuse those a choice would not hold, and nonsense", async () => {
		for (const target of [{ kind: "role", id: LEAD }, { kind: "role", id: BOSS }]) {
			expect(await post(target, ["skip"])).toEqual({ status: 400, body: { error: "exempt" } });
			expect((await post(target, [])).status).toBe(200);
		}
		expect((await post({ kind: "role", id: G }, ["skip"])).status).toBe(400);
		expect((await post({ kind: "everyone" }, ["privacy"])).status).toBe(400);
		expect((await post({ kind: "role", id: DJ }, ["skip"], "global")).status).toBe(400);
	});
	test("every server's are shown on a server's page", async () => {
		expect((await post({ kind: "everyone" }, ["lyrics"], "global")).status).toBe(200);
		expect((await call("web", "GET")).body.global).toEqual(["lyrics"]);
	});
	test("the commands flag blocks from some commands, not from the whole bot", async () => {
		const blocks = (as: string, method: string, body?: unknown, blockId?: string) => call(as, method, body, G, "blocks", blockId);
		expect((await call(CAT, "GET")).status).toBe(200);
		expect((await blocks(BOB, "GET")).status).toBe(403);
		const mine = await blocks(CAT, "POST", { userId: BOB, until: null, commands: ["skip"] });
		expect(mine.status).toBe(200);
		expect(mine.body).toMatchObject({ canEdit: true, canBlockAll: false, blocks: [{ userId: BOB, commands: ["skip"] }] });
		expect(await blocks(CAT, "POST", { userId: BOB, until: null })).toEqual({ status: 403, body: { error: "whole-bot" } });
		// Whoever may turn commands back on is not held to it
		expect((await blocks(CAT, "POST", { userId: CAT, until: null, commands: ["skip"] })).body).toEqual({ error: "exempt" });
		expect((await blocks(CAT, "POST", { userId: ANN, until: null, commands: ["skip"] })).body).toEqual({ error: "admin" });
		// An administrator's block from the whole bot is neither replaced nor lifted with it
		expect((await blocks(ANN, "POST", { userId: BOB, until: null })).body.canBlockAll).toBe(true);
		expect((await blocks(CAT, "POST", { userId: BOB, until: null, commands: ["skip"] })).status).toBe(403);
		const { id } = levelBlocks(G)[0]!;
		expect((await blocks(CAT, "DELETE", undefined, id)).status).toBe(403);
		expect((await blocks(ANN, "DELETE", undefined, id)).status).toBe(200);
		expect(levelBlocks(G)).toEqual([]);
	});
});
