import type { CustomAudioPlayer } from "../custom";
import { runningFleet } from "../fleet/fleet";
import { serverValue } from "../serverSetting";
import { connectionByKey } from "./native";

/** A server's 24/7 mode: whether it is on, and its channels (none: wherever the main bot is). */
export function alwaysOnSetting(guildId: string): { on: boolean; channels: string[] } {
	const on = serverValue(guildId, "alwaysOn") === true;
	return { on, channels: on ? (serverValue(guildId, "alwaysOnChannel") ?? []) : [] };
}

/**
 * Whether this helper's player may run the radio: only in a 24/7 channel.
 * Anywhere else radio stays with the main bot.
 */
export function helperKeepsRadio(player: Pick<CustomAudioPlayer, "guildId" | "voiceKey">): boolean {
	const channelId = connectionByKey(player.voiceKey)?.channelId;
	return !!channelId && alwaysOnSetting(player.guildId).channels.includes(channelId);
}

/** How many 24/7 channels a server can have: one for the main bot and one for each helper added to it. */
export function alwaysOnLimit(guildId: string): number {
	return 1 + (runningFleet()?.status() ?? []).filter((bot) => bot.guildIds.includes(guildId)).length;
}
