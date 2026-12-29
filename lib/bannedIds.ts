import { GLOBAL_SERVER_ID } from "./guildSetting";
import { logger } from "./log/logger";
import { addBlock, levelBlocks } from "./memberBlock";
import { readSetting, writeJsonSync } from "./setting";
import { addBan, levelBans } from "./songBan";

const log = logger("bot");

/** Shown on the dashboard as who made the ban or block. */
const BY = "Banned IDs";

const VIDEO_ID = /^[\w-]{11}$/;
const USER_ID = /^\d{15,25}$/;

/**
 * Move what the old BANNED_IDS setting holds, videos and people in one list,
 * to song bans and blocked members, for every server and with no end.
 *
 * Run at start, once the bans and blocks are loaded. An entry leaves the
 * setting only once it is kept in its new place, so a move cut short, or a
 * full list, is tried again at the next start. The setting is left as an empty
 * list rather than removed: versions before this one, which an update that
 * fails goes back to, cannot play without it.
 */
export function moveBannedIds(file = `${process.cwd()}/data/setting.json`) {
	const setting = readSetting();
	const ids = setting.BANNED_IDS;
	if (!Array.isArray(ids) || !ids.length) return;
	try {
		const left: string[] = [];
		const unknown: string[] = [];
		let songs = 0;
		let members = 0;
		for (const id of new Set(ids.map(String))) {
			if (VIDEO_ID.test(id)) {
				if (banned(id) || addBan(GLOBAL_SERVER_ID, { kind: "video", videoId: id, until: null }, { by: BY })) songs++;
				else left.push(id);
			} else if (USER_ID.test(id)) {
				if (blocked(id) || addBlock(GLOBAL_SERVER_ID, { userId: id, until: null }, { by: BY })) members++;
				else left.push(id);
			} else unknown.push(id);
		}
		setting.BANNED_IDS = left;
		writeJsonSync(file, setting);
		log.info(`Banned IDs moved: ${songs} to song bans, ${members} to blocked members`);
		if (unknown.length) log.warn(`Banned IDs dropped, neither a video nor a person: ${unknown.join(", ")}`);
		if (left.length) log.warn(`${left.length} banned IDs not moved and not in force: the list for every server is full`);
	} catch (error) {
		log.error("Could not move the banned IDs to song bans and blocked members", { error });
	}
}

/** Already banned for good, everywhere. */
const banned = (videoId: string) =>
	levelBans(GLOBAL_SERVER_ID).some((ban) => ban.kind === "video" && ban.value === videoId && ban.until === null);

/** Already blocked for good from all of the bot, everywhere. */
const blocked = (userId: string) =>
	levelBlocks(GLOBAL_SERVER_ID).some((block) => block.userId === userId && block.until === null && !block.commands);
