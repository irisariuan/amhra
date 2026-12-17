import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Collection } from "discord.js";
import type { CustomAudioPlayer, Resource } from "../lib/custom";
import { setUserSetting, useUserSettingFile } from "../lib/userSetting";
import {
	guildHistory,
	listensOf,
	noteTrackStart,
	recordSkip,
	useHistoryFile,
} from "../lib/voice/listenHistory";

/**
 * Personal choices and helper bots. A helper plays in another voice channel
 * of the same server, so the people who hear its songs are the ones in the
 * helper's channel, not the main bot's.
 *
 * The `test.failing` cases describe what should happen and do not yet: they
 * pass while the gap is there, and fail (so get turned into plain tests)
 * once it is fixed.
 */

const dir = mkdtempSync(join(tmpdir(), "personal-"));
useHistoryFile(join(dir, "history.json"));
useUserSettingFile(join(dir, "users.json"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const MAIN_BOT = "main-bot";
const HELPER_BOT = "helper-bot";

function voiceChannel(id: string, people: string[], bots: string[]) {
	const members = new Collection<string, { user: { bot: boolean } }>();
	for (const p of people) members.set(p, { user: { bot: false } });
	for (const b of bots) members.set(b, { user: { bot: true } });
	return { id, members };
}

/** A server where the main bot sits with `inMain` and a helper with `inHelper`. */
function server(guildId: string, inMain: string[], inHelper: string[]) {
	const mainVoice = voiceChannel("vc-main", inMain, [MAIN_BOT]);
	const helperVoice = voiceChannel("vc-helper", inHelper, [HELPER_BOT]);
	const cache = new Collection<string, { voice: { channel: unknown } }>();
	cache.set(MAIN_BOT, { voice: { channel: mainVoice } });
	cache.set(HELPER_BOT, { voice: { channel: helperVoice } });
	for (const p of inMain) cache.set(p, { voice: { channel: mainVoice } });
	for (const p of inHelper) cache.set(p, { voice: { channel: helperVoice } });
	const guild = {
		id: guildId,
		members: { me: cache.get(MAIN_BOT), cache, resolve: (id: string) => cache.get(id) ?? null },
	};
	// The text channel the command was typed in.
	const text = { id: "text", guild };
	return { guild, text };
}

function player(guildId: string, channel: unknown, helper: boolean) {
	return {
		guildId,
		queueId: 1,
		channel,
		helper: helper ? { botId: "h1", userId: HELPER_BOT } : null,
	} as unknown as CustomAudioPlayer;
}

const song = (id: string): Resource =>
	({ url: `https://www.youtube.com/watch?v=${id}`, title: id, details: { durationInSec: 200 } }) as unknown as Resource;

describe("listen history with a helper bot", () => {
	test("the main bot's songs go to the people in the main bot's channel", () => {
		const { text } = server("g1", ["alice"], ["bob"]);
		noteTrackStart(player("g1", text, false), song("mainsong001"));
		expect(listensOf("alice").map((e) => e.id)).toContain("mainsong001");
		expect(listensOf("bob").map((e) => e.id)).not.toContain("mainsong001");
	});

	test("someone who turned listen history off is never named, with a helper either", () => {
		setUserSetting("carol", { privacy: { listenHistory: false } });
		const { text } = server("g2", ["carol"], ["carol2"]);
		noteTrackStart(player("g2", text, true), song("helpsong002"));
		expect(listensOf("carol")).toEqual([]);
	});

	test.failing("a helper's songs go to the people in the helper's channel", () => {
		const { text } = server("g3", ["dave"], ["erin"]);
		noteTrackStart(player("g3", text, true), song("helpsong003"));
		expect(listensOf("erin").map((e) => e.id)).toContain("helpsong003");
	});

	test.failing("a helper's songs are not put under the names of people in the main bot's channel", () => {
		const { text } = server("g4", ["frank"], ["gina"]);
		noteTrackStart(player("g4", text, true), song("helpsong004"));
		expect(listensOf("frank").map((e) => e.id)).not.toContain("helpsong004");
	});

	test.failing("an early skip on the main bot marks the main bot's song, though a helper started one since", () => {
		const { text } = server("g5", ["hana"], ["ivan"]);
		noteTrackStart(player("g5", text, false), song("mainsong005"));
		noteTrackStart(player("g5", text, true), song("helpsong005"));
		// The main bot's song is skipped at once (lib/voice/core.ts: recordSkip(guildId))
		recordSkip("g5");
		const history = guildHistory("g5");
		expect(history.find((e) => e.id === "mainsong005")?.skipped).toBe(true);
		expect(history.find((e) => e.id === "helpsong005")?.skipped).toBeUndefined();
	});
});
