import { offFor, withOff, type OffLevel, type OffPerson, type OffTarget } from "./commandOffPlan";
import { GLOBAL_SERVER_ID } from "./guildSetting";
import { logger } from "./log/logger";
import { settingStore } from "./settingStore";

const log = logger("dashboard");

/**
 * Commands turned off for everyone or a role, per server and for every server
 * ("*"). A file, like the member blocks, so a check never waits on the
 * database.
 */
const store = settingStore<OffLevel>(`${process.cwd()}/data/commandsOff.json`);

/** Point the store at another file, for tests. */
export const useCommandsOffFile = store.use;

const isList = (list: unknown) => Array.isArray(list) && list.every((key) => typeof key === "string");

/** A level as the file has it. Throws when the file was broken, as by a hand edit. */
function readLevel(level: string): OffLevel {
	const { everyone = [], roles = {} } = store.get(level);
	if (!isList(everyone) || typeof roles !== "object" || !roles || !Object.values(roles).every(isList)) {
		throw new Error(`Not a list of commands under ${level}`);
	}
	return store.get(level);
}

let said = false;
/**
 * What a level has turned off. `level` is a guild id or "*". A broken file
 * turns nothing off, rather than stopping every command; it is said once, and
 * the file is left as it is (setOff throws) until someone mends it.
 */
export function offLevel(level: string): OffLevel {
	try {
		return readLevel(level);
	} catch (error) {
		if (!said) log.error("Could not read data/commandsOff.json: no command is off until it is mended", { error });
		said = true;
		return {};
	}
}

/** Replace what is off for a target at a level. False when the level is full. Throws when the file is broken. */
export function setOff(level: string, target: OffTarget, off: string[]): boolean {
	const next = withOff(readLevel(level), target, off);
	if (!next) return false;
	store.replace(level, next);
	return true;
}

/** Where a command is turned off for someone in a guild (or in DMs, with guildId null); null when it is not. */
export function commandOffIn(guildId: string | null, command: string, who: OffPerson) {
	return offFor(command, { server: guildId ? offLevel(guildId) : {}, global: offLevel(GLOBAL_SERVER_ID) }, who);
}
