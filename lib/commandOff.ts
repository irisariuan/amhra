import { offFor, withOff, type OffLevel, type OffPerson, type OffTarget } from "./commandOffPlan";
import { GLOBAL_SERVER_ID } from "./guildSetting";
import { settingStore } from "./settingStore";

/**
 * Commands turned off for everyone or a role, per server and for every server
 * ("*"). A file, like the member blocks, so a check never waits on the
 * database.
 */
const store = settingStore<OffLevel>(`${process.cwd()}/data/commandsOff.json`);

/** Point the store at another file, for tests. */
export const useCommandsOffFile = store.use;

/** What a level has turned off. `level` is a guild id or "*". */
export const offLevel = (level: string): OffLevel => store.get(level);

/** Replace what is off for a target at a level. False when the level is full. */
export function setOff(level: string, target: OffTarget, off: string[]): boolean {
	const next = withOff(store.get(level), target, off);
	if (!next) return false;
	store.replace(level, next);
	return true;
}

/** Where a command is turned off for someone in a guild (or in DMs, with guildId null); null when it is not. */
export function commandOffIn(guildId: string | null, command: string, who: OffPerson) {
	return offFor(command, { server: guildId ? offLevel(guildId) : {}, global: offLevel(GLOBAL_SERVER_ID) }, who);
}
