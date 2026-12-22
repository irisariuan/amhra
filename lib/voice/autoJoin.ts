import type { VoiceState } from "discord.js";
import type { CustomClient } from "../custom";
import { serverValue } from "../serverSetting";
import { logger } from "../log/logger";
import { getAudioPlayer, getConnection, joinVoice } from "./core";
import { helperConnectionIn } from "./native";
import { guildLanguage } from "./voiceCommands";

const log = logger("voice");

let boundClient: CustomClient | null = null;

/**
 * Follow members into voice, in guilds that turned on auto-join (dashboard Server settings).
 *
 * Only an idle bot follows: one already in a channel of the guild stays put,
 * so someone opening a second call never pulls it away from the first. Call
 * once at boot.
 */
export function bindAutoJoin(client: CustomClient) {
	if (boundClient === client) return;
	boundClient = client;
	client.on("voiceStateUpdate", (before, after) => follow(client, before, after));
}

function follow(client: CustomClient, before: VoiceState, after: VoiceState) {
	const channel = after.channel;
	if (!channel || before.channelId === after.channelId) return;
	if (after.member?.user.bot) return;
	const guild = after.guild;
	if (!serverValue(guild.id, "autoJoin")) return;
	if (channel.id === guild.afkChannelId || !channel.joinable) return;
	// The connection is registered the moment a join starts, so two members
	// arriving together still make one join between them.
	if (getConnection(guild.id) || guild.members.me?.voice.channelId) return;
	// A helper already plays there.
	if (helperConnectionIn(guild.id, channel.id)) return;

	log.info(`Auto-joining channel ${channel.id}`, { guild: guild.id });
	const connection = joinVoice(channel, guild);
	const player = getAudioPlayer(client, guild.id, channel, guildLanguage(guild));
	if (player) connection.subscribe(player);
}
