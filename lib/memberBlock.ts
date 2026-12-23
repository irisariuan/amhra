import { randomUUID } from "node:crypto";
import { GLOBAL_SERVER_ID } from "./guildSetting";
import {
	blockActive,
	findBlock,
	withBlock,
	type CheckedBlock,
	type MemberBlock,
} from "./moderationPlan";
import { settingStore } from "./settingStore";

/**
 * Members blocked from the bot, or from some of its commands, per server and
 * for every server ("*"). A
 * file, like the song bans, so a check never waits on the database.
 */
const store = settingStore<{ blocks: MemberBlock[] }>(`${process.cwd()}/data/memberBlocks.json`);

/** Point the store at another file, for tests. */
export const useMemberBlockFile = store.use;

/** A level's blocks still running. `level` is a guild id or "*". */
export function levelBlocks(level: string, now = Date.now()): MemberBlock[] {
	return (store.get(level).blocks ?? []).filter((block) => blockActive(block, now));
}

/** Block someone at a level, in place of any block they already had there. Null when the level is full. */
export function addBlock(
	level: string,
	checked: CheckedBlock,
	extra: { by: string; name?: string | null },
	now = Date.now(),
): MemberBlock | null {
	const block: MemberBlock = {
		id: randomUUID(),
		userId: checked.userId,
		...(extra.name ? { name: extra.name } : {}),
		until: checked.until,
		...(checked.commands ? { commands: checked.commands } : {}),
		...(checked.reason ? { reason: checked.reason } : {}),
		by: extra.by,
		createdAt: now,
	};
	const next = withBlock(store.get(level).blocks ?? [], block, now);
	if (!next) return null;
	store.replace(level, { blocks: next });
	return block;
}

/** Lift a block; the lifted block, or null when there is none with that id. */
export function removeBlock(level: string, id: string, now = Date.now()): MemberBlock | null {
	const blocks = store.get(level).blocks ?? [];
	const found = blocks.find((block) => block.id === id);
	if (!found) return null;
	const kept = blocks.filter((block) => block.id !== id && blockActive(block, now));
	store.replace(level, kept.length ? { blocks: kept } : {});
	return found;
}

/** Someone's block from some commands only, at a level. */
export function commandBlockAt(level: string, userId: string, now = Date.now()): MemberBlock | undefined {
	return levelBlocks(level, now).find((block) => block.userId === userId && block.commands);
}

/** What keeps someone from all of the bot in a guild (or in DMs, with guildId null), if anything. */
export function memberBlockFor(guildId: string | null, userId: string, now = Date.now()) {
	return findBlock(
		{
			server: guildId ? levelBlocks(guildId, now) : [],
			global: levelBlocks(GLOBAL_SERVER_ID, now),
		},
		userId,
		now,
	);
}
