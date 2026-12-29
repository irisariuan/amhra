import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomAudioPlayer, type CustomClient } from "../lib/custom";
import { noteLinkOwner, useDashboardLinkFile } from "../lib/dashboardLinkOwner";
import { Permission } from "../lib/db/permission";
import * as sources from "../lib/lyricsSources";
import { replaceUserSetting, setUserSetting, userSetting, useUserSettingFile } from "../lib/userSetting";
import * as native from "../lib/voice/native";

/** Picking where lyrics are from on the dashboard, and what the bot shows them next time. */

const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const accounts = await import("../lib/db/account");
const sessions = await import("../lib/db/session");
const { initServer } = await import("../lib/server/core");
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

const dir = mkdtempSync(join(tmpdir(), "lyrics-route-"));
useDashboardLinkFile(join(dir, "links.json"));
useUserSettingFile(join(dir, "users.json"));

const G = "111111111111111152";
const LOUNGE = "200000000000000052";
const guild = {
	id: G,
	channels: { cache: new Map() },
	voiceStates: { cache: new Map([["member", { channelId: LOUNGE }]]) },
	members: { me: { voice: { channelId: LOUNGE } } },
};
const guilds = new Map([[G, guild]]);
const client = {
	user: { id: "main" },
	guilds: { cache: guilds, fetch: async (id: string) => guilds.get(id) },
	player: new Map([[G, new CustomAudioPlayer(G)]]),
} as unknown as CustomClient;

const lookup = spyOn(sources, "findQueryLyrics").mockResolvedValue({ sources: [], source: null, lyrics: null });
// The token of a /dashboard link is the id of whom it was made for
const spies = [
	lookup,
	spyOn(sessions, "signOutLegacySessions").mockResolvedValue(null),
	spyOn(accounts, "getAnonymousAccount").mockImplementation(
		async (token) => ({ id: `lyrics-${token}`, type: "anonymous", permission: Permission.User, guildScope: [G] }) as never,
	),
	spyOn(native, "getNativeConnection").mockImplementation((id) => (id === G ? ({ channelId: LOUNGE } as never) : undefined)),
	spyOn(native, "nativeVoiceActive").mockReturnValue(true),
];

let server: Server;
const timer = spyOn(globalThis, "setInterval");
beforeAll(async () => {
	noteLinkOwner("lyrics-member", "member", Date.now() + 60_000);
	const app = initServer(client);
	server = await new Promise<Server>((resolve) => {
		const made = app.listen(0, () => resolve(made));
	});
});
afterAll(() => {
	server.close();
	for (const made of timer.mock.results) clearInterval(made.value as NodeJS.Timeout);
	timer.mockRestore();
	for (const spy of spies) spy.mockRestore();
	rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => replaceUserSetting("member", {}));

const base = () => `http://localhost:${(server.address() as AddressInfo).port}/api/lyrics/${G}`;
const headers = { "content-type": "application/json", authorization: "Anon member" };
const pick = (source: unknown) => fetch(`${base()}/source`, { method: "POST", headers, body: JSON.stringify({ link: null, source }) });

describe("picking a lyrics source", () => {
	test("is remembered, used for the next lookup, and forgotten again", async () => {
		setUserSetting("member", { language: "ja" as never });
		expect(await (await pick("youtube-music")).json()).toEqual({ saved: true });
		expect(userSetting("member")).toEqual({ language: "ja", lyricsChoice: { kind: "youtube-music" } } as never);

		const reply = await (await fetch(`${base()}?q=song&lang=zh-TW`, { headers })).json();
		expect(reply.picked).toBe(true);
		expect(lookup.mock.lastCall?.[3]).toEqual({ choice: { kind: "youtube-music" }, language: "zh-TW" });

		expect(await (await pick(null)).json()).toEqual({ saved: true });
		expect(userSetting("member")).toEqual({ language: "ja" } as never);
		expect((await (await fetch(`${base()}?q=song`, { headers })).json()).picked).toBe(false);
	});

	test("refuses what is no source of the song", async () => {
		expect((await pick("captions:.en")).status).toBe(409);
		expect((await pick(5)).status).toBe(400);
		expect(userSetting("member")).toEqual({});
	});
});
