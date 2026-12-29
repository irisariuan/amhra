import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moveBannedIds } from "../lib/bannedIds";
import { GLOBAL_SERVER_ID } from "../lib/guildSetting";
import { addBlock, levelBlocks, memberBlockFor, useMemberBlockFile } from "../lib/memberBlock";
import { provideSetting, readSetting, type Setting } from "../lib/setting";
import { addBan, levelBans, songBanFor, useSongBanFile } from "../lib/songBan";
import { MAX_BANS_PER_LEVEL } from "../lib/songBanPlan";

const VIDEO = "dQw4w9WgXcQ";
/** A video id made of digits only is still a video's: people's are longer. */
const DIGITS = "12345678901";
const PERSON = "123456789012345678";

let dir: string;
let file: string;
let before: Setting;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "banned-ids-"));
	file = join(dir, "setting.json");
	useSongBanFile(join(dir, "songBans.json"));
	useMemberBlockFile(join(dir, "memberBlocks.json"));
	before = readSetting();
});

afterEach(() => {
	provideSetting(before);
	useSongBanFile(`${process.cwd()}/data/songBans.json`);
	useMemberBlockFile(`${process.cwd()}/data/memberBlocks.json`);
	rmSync(dir, { recursive: true, force: true });
});

const holds = (ids: unknown) => provideSetting({ CLIENT_ID: "1", BANNED_IDS: ids } as Setting);
const saved = () => JSON.parse(readFileSync(file, "utf8"));

describe("moveBannedIds", () => {
	test("videos become song bans and people blocks, for every server, with no end", () => {
		holds([VIDEO, PERSON, DIGITS, "nonsense"]);
		moveBannedIds(file);
		expect(songBanFor("5", { videoId: VIDEO, title: null })?.ban.until).toBeNull();
		expect(songBanFor("5", { videoId: DIGITS, title: null })?.scope).toBe("global");
		expect(memberBlockFor("5", PERSON)?.block.until).toBeNull();
		expect(levelBlocks(GLOBAL_SERVER_ID)).toHaveLength(1);
		// Kept as an empty list, for a version before this one to go back to
		expect(saved()).toEqual({ CLIENT_ID: "1", BANNED_IDS: [] });
	});

	test("one already banned or blocked for good is not added again, a shorter one is made longer", () => {
		const own = addBan(GLOBAL_SERVER_ID, { kind: "video", videoId: VIDEO, until: null, reason: "mine" }, { by: "me" });
		addBlock(GLOBAL_SERVER_ID, { userId: PERSON, until: Date.now() + 60_000, commands: ["play"] }, { by: "me" });
		holds([VIDEO, PERSON]);
		moveBannedIds(file);
		expect(levelBans(GLOBAL_SERVER_ID)).toEqual([own!]);
		expect(levelBlocks(GLOBAL_SERVER_ID)).toHaveLength(1);
		expect(memberBlockFor(null, PERSON)?.block.until).toBeNull();
	});

	test("what does not fit stays in the setting", () => {
		for (let i = 0; i < MAX_BANS_PER_LEVEL; i++) {
			addBan(GLOBAL_SERVER_ID, { kind: "name", pattern: `song ${i}`, until: null }, { by: "me" });
		}
		holds([VIDEO, PERSON]);
		moveBannedIds(file);
		expect(saved().BANNED_IDS).toEqual([VIDEO]);
		expect(memberBlockFor(null, PERSON)).not.toBeNull();
	});

	test("a ban list that cannot be read loses nothing", () => {
		writeFileSync(join(dir, "songBans.json"), "{");
		holds([VIDEO]);
		moveBannedIds(file);
		expect(readSetting().BANNED_IDS).toEqual([VIDEO]);
	});

	test("nothing to move writes nothing", () => {
		for (const ids of [undefined, []]) {
			holds(ids);
			moveBannedIds(file);
			expect(() => saved()).toThrow();
		}
	});
});
