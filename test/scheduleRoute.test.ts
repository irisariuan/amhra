import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomAudioPlayer, type CustomClient } from "../lib/custom";
import { noteLinkOwner, useDashboardLinkFile } from "../lib/dashboardLinkOwner";
import { Permission } from "../lib/db/permission";
import { replaceGuildSetting, useGuildSettingFile } from "../lib/guildSetting";
import * as core from "../lib/voice/core";
import * as native from "../lib/voice/native";
import { clearSchedules, listSchedules } from "../lib/voice/schedule";

/** Scheduling a song from the dashboard's own form, held to DJs where the server says so. */

const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const accounts = await import("../lib/db/account");
const sessions = await import("../lib/db/session");
const { initServer } = await import("../lib/server/core");
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

const dir = mkdtempSync(join(tmpdir(), "schedule-route-"));
useGuildSettingFile(join(dir, "guilds.json"));
useDashboardLinkFile(join(dir, "links.json"));

const G = "111111111111111151";
const LOUNGE = "200000000000000051";
const DJ_ROLE = "300000000000000051";
const url = "https://www.youtube.com/watch?v=aaaaaaaaaaa";

const guild = {
	id: G,
	channels: { cache: new Map() },
	voiceStates: { cache: new Map(["member", "dj"].map((id) => [id, { channelId: LOUNGE }])) },
	members: {
		me: { voice: { channelId: LOUNGE } },
		fetch: async (asked: string | { user: string }) => {
			const id = typeof asked === "string" ? asked : asked.user;
			return { id, guild, permissions: { has: () => false }, roles: { cache: new Map(id === "dj" ? [[DJ_ROLE, {}]] : []) } };
		},
	},
};
const guilds = new Map([[G, guild]]);
const client = {
	user: { id: "main" },
	guilds: { cache: guilds, fetch: async (id: string) => guilds.get(id) },
	player: new Map([[G, new CustomAudioPlayer(G)]]),
} as unknown as CustomClient;

// The token of a /dashboard link is the id of whom it was made for
const spies = [
	spyOn(sessions, "signOutLegacySessions").mockResolvedValue(null),
	spyOn(accounts, "getAnonymousAccount").mockImplementation(
		async (token) => ({ id: `link-${token}`, type: "anonymous", permission: Permission.User, guildScope: [G] }) as never,
	),
	spyOn(native, "getNativeConnection").mockImplementation((id) => (id === G ? ({ channelId: LOUNGE } as never) : undefined)),
	spyOn(native, "nativeVoiceActive").mockReturnValue(true),
	spyOn(core, "getVideoInfo").mockResolvedValue({ video_details: { title: "Song", url, durationInSec: 100 } } as never),
];

let server: Server;
const timer = spyOn(globalThis, "setInterval");
beforeAll(async () => {
	for (const id of ["member", "dj"]) noteLinkOwner(`link-${id}`, id, Date.now() + 60_000);
	const app = await initServer(client);
	server = await new Promise<Server>((resolve) => {
		const made = app.listen(0, () => resolve(made));
	});
});
afterAll(() => {
	server.close();
	for (const made of timer.mock.results) clearInterval(made.value as NodeJS.Timeout);
	timer.mockRestore();
	clearSchedules(G);
	for (const spy of spies) spy.mockRestore();
	rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
	clearSchedules(G);
	replaceGuildSetting(G, { djOnly: true, roles: { [DJ_ROLE]: ["dj"] } });
});

const add = (who: string) =>
	fetch(`http://localhost:${(server.address() as AddressInfo).port}/api/schedule/add`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Anon ${who}` },
		body: JSON.stringify({ guildId: G, url, at: Date.now() + 3_600_000 }),
	});

describe("POST /api/schedule/add", () => {
	test("turns down someone who is not a DJ, and says why", async () => {
		const res = await add("member");
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "dj-only" });
		expect(listSchedules(G)).toHaveLength(0);
	});
	test("lets a DJ schedule", async () => {
		expect((await add("dj")).status).toBe(200);
		expect(listSchedules(G)).toHaveLength(1);
	});
	test("lets anyone schedule while the setting is off", async () => {
		replaceGuildSetting(G, {});
		expect((await add("member")).status).toBe(200);
		expect(listSchedules(G)).toHaveLength(1);
	});
});
