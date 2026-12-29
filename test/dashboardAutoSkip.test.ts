import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomAudioPlayer, type CustomClient } from "../lib/custom";
import { setGuildSetting, useGuildSettingFile } from "../lib/guildSetting";
import { SongEditType } from "../lib/server/event";
import { SongEditRequestSchema } from "../lib/server/schema";
import { handleSongInterruption } from "../lib/server/songEdit";

/** Skipping non-music parts, switched from the dashboard's player settings. */

const dir = mkdtempSync(join(tmpdir(), "amhra-auto-skip-"));
beforeAll(() => {
	useGuildSettingFile(join(dir, "guilds.json"));
	setGuildSetting("locked", { locked: ["autoSkip"] });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function playerIn(guildId: string) {
	const player = new CustomAudioPlayer(guildId);
	const client = { player: new Map([[guildId, player]]) } as unknown as CustomClient;
	const set = (autoSkip: boolean) =>
		handleSongInterruption(client, SongEditRequestSchema.parse({ action: SongEditType.AutoSkip, guildId, detail: { autoSkip } }));
	return { player, set };
}

describe("the autoSkip edit", () => {
	test("turns it on and off, and the player reports it", async () => {
		const { player, set } = playerIn("open");
		expect(player.getData().autoSkip).toBe(false);
		expect(await set(true)).toBe(200);
		expect(player.customSetting.autoSkipSegment).toBe(true);
		expect(player.getData().autoSkip).toBe(true);
		expect(await set(false)).toBe(200);
		expect(player.getData().autoSkip).toBe(false);
	});

	test("is turned down where a web admin locked it", async () => {
		const { player, set } = playerIn("locked");
		expect(await set(true)).toEqual({ status: 403, error: "locked" });
		expect(player.getData().autoSkip).toBe(false);
	});

	test("needs a yes or no", () => {
		expect(SongEditRequestSchema.safeParse({ action: "autoSkip", guildId: "open", detail: {} }).success).toBe(false);
	});
});

describe("the non-music parts", () => {
	test("are listed for the song that plays, in seconds", () => {
		const { player } = playerIn("parts");
		expect(player.getData().nonMusic).toEqual([]);
		player.nowPlaying = {
			url: "https://www.youtube.com/watch?v=parts",
			title: "Parts",
			channel: { name: "", url: "" },
			details: { title: "Parts", durationInSec: 200, thumbnails: [] },
			segments: [{ segment: [0, 12.5] }, { segment: [190, 200] }],
		} as never;
		player.isPlaying = true;
		expect(player.getData().nonMusic).toEqual([[0, 12.5], [190, 200]]);
		player.nowPlaying = { ...player.nowPlaying, segments: null } as never;
		expect(player.getData().nonMusic).toEqual([]);
	});
});
