import { afterAll, expect, spyOn, test } from "bun:test";
import type { CustomClient } from "../lib/custom";
import * as fleetModule from "../lib/fleet/fleet";
import * as native from "../lib/voice/native";

// The routes reach the database module, which only wants a URL to exist; nothing connects.
const hadUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
const { botsBeside } = await import("../lib/server/helperRoutes");
if (hadUrl === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = hadUrl;

/** The helpers a server's player page lists beside the main bot. */

const G = "111111111111111111";
const bots = [
	{ id: "h1", userId: "501", username: "Amhra Helper", avatar: "abc", guildIds: [G], seats: [] },
	{ id: "h2", userId: "502", username: "Plain Helper", avatar: null, guildIds: [G], seats: [] },
];
const seat = (botId: string, guildId = G) => ({
	key: `${guildId}/${botId}`,
	guildId,
	channelId: "200000000000000001",
	helper: { botId },
});
const running = spyOn(fleetModule, "runningFleet").mockImplementation(() => ({ status: () => bots }) as never);
const connections = spyOn(native, "helperConnections").mockImplementation(
	() => [seat("h1"), seat("h2"), seat("h1", "222222222222222222")] as never,
);
afterAll(() => {
	running.mockRestore();
	connections.mockRestore();
});

test("each helper in the server comes with its name and its picture, if it has one", () => {
	const client = { guilds: { cache: new Map() } } as unknown as CustomClient;
	expect(botsBeside(client, { guildId: G }).map(({ botId, name, avatarUrl }) => ({ botId, name, avatarUrl }))).toEqual([
		{ botId: "h1", name: "Amhra Helper", avatarUrl: "https://cdn.discordapp.com/avatars/501/abc.png?size=64" },
		{ botId: "h2", name: "Plain Helper", avatarUrl: null },
	]);
});
