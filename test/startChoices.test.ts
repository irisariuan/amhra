import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomAudioPlayer } from "../lib/custom";
import { useGuildSettingFile } from "../lib/guildSetting";
import { setUserSetting, useUserSettingFile } from "../lib/userSetting";

/**
 * A member's own start choices (startedBy), and taking them back when their
 * /play found nothing (startFailed).
 */

const dir = mkdtempSync(join(tmpdir(), "amhra-start-"));
beforeAll(() => {
	useUserSettingFile(join(dir, "users.json"));
	useGuildSettingFile(join(dir, "guilds.json"));
	setUserSetting("alice", { startRadio: true, startLoop: false, startAutoSkip: true });
	setUserSetting("bob", { startRadio: false });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** An idle player whose session ran dry with loop on and nothing else chosen. */
function idlePlayer() {
	const player = new CustomAudioPlayer("start-guild");
	player.customSetting = { looping: true };
	return player;
}
const loopFromStart = (player: CustomAudioPlayer) => (player as unknown as { loopFromStart: boolean }).loopFromStart;
const queued = (player: CustomAudioPlayer) =>
	player.queue.push({ url: "https://www.youtube.com/watch?v=aaaaaaaaaaa", repeating: false });

describe("startedBy and startFailed", () => {
	test("the starter's choices go on top", () => {
		const player = idlePlayer();
		player.startedBy("alice");
		expect(player.customSetting).toEqual({ looping: false, autoSuggest: true, autoSkipSegment: true });
		expect(loopFromStart(player)).toBe(false);
	});

	test("the starter's failed /play puts back what was there before", () => {
		const player = idlePlayer();
		(player as unknown as { loopFromStart: boolean }).loopFromStart = true;
		player.startedBy("alice");
		player.startFailed("alice");
		expect(player.customSetting).toEqual({ looping: true });
		expect(loopFromStart(player)).toBe(true);
		// The next /play starts the session afresh, with its own starter's choices
		player.startedBy("bob");
		expect(player.customSetting).toEqual({ looping: true, autoSuggest: false });
	});

	test("another member's failed /play during the starter's search leaves the starter's choices", () => {
		const player = idlePlayer();
		player.startedBy("alice");
		// Bob's /play comes while Alice's search runs: the session is Alice's
		player.startedBy("bob");
		player.startFailed("bob");
		expect(player.customSetting).toEqual({ looping: false, autoSuggest: true, autoSkipSegment: true });
		// Still Alice's: her own failure undoes her start
		player.startFailed("alice");
		expect(player.customSetting).toEqual({ looping: true });
	});

	test("a /loop or /radio during the search survives the starter's failure", () => {
		const player = idlePlayer();
		player.startedBy("alice");
		player.toggleLoop();
		player.customSetting.autoSuggest = false;
		player.startFailed("alice");
		// Only auto-skip still held what startedBy wrote
		expect(player.customSetting).toEqual({ looping: true, autoSuggest: false });
	});

	test("nothing is undone once something is queued", () => {
		const player = idlePlayer();
		player.startedBy("alice");
		queued(player);
		player.startFailed("alice");
		expect(player.customSetting).toEqual({ looping: false, autoSuggest: true, autoSkipSegment: true });
	});

	test("joining a session that is playing changes nothing", () => {
		const player = idlePlayer();
		queued(player);
		player.startedBy("alice");
		expect(player.customSetting).toEqual({ looping: true });
	});
});
