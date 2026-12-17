import { settingStore } from "./settingStore";
import type { RoleFlag, ServerValues } from "./serverSettingPlan";

/**
 * What each guild has chosen for itself, and who in it may choose.
 *
 * The entry under {@link GLOBAL_SERVER_ID} is not a guild: it holds what a web
 * admin set for every server at once. lib/serverSettingPlan.ts says which of
 * the three levels wins.
 */
export interface GuildSetting extends ServerValues {
	/**
	 * Roles whose members may change some of this guild's settings, besides
	 * its administrators: role id to the flags it was given.
	 */
	roles?: Record<string, RoleFlag[]>;
	/**
	 * Settings a web admin has locked: here, for this guild alone; under
	 * {@link GLOBAL_SERVER_ID}, for every guild. Nobody below changes them.
	 */
	locked?: string[];
}

/** The id the choices for every server are kept under. No guild has it. */
export const GLOBAL_SERVER_ID = "*";

const store = settingStore<GuildSetting>(`${process.cwd()}/data/guildSetting.json`);

export const guildSetting = store.get;
export const setGuildSetting = store.set;
export const replaceGuildSetting = store.replace;
export const allGuildSettings = store.all;
/** Point the store at another file, for tests. */
export const useGuildSettingFile = store.use;
