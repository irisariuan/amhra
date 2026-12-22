import { type Channel, ChannelType, type GuildBasedChannel, type VoiceBasedChannel, type VoiceChannel } from "discord.js";
import type { CustomClient } from "../custom";
import { withoutVoiceScope, withVoiceScope } from "../fleet/scope";
import type { Language } from "../interaction";
import { callHelper, claimHelper, helperAvailable } from "./alwaysOn";
import { getAudioPlayer, getConnection, joinVoice, needsHelper, type VoiceHandle } from "./core";
import { helperConnectionIn } from "./native";

export type Brought =
	| { connection: VoiceHandle }
	/** `busy`: the bot has music on and stays; `no-helper`: the helper that was to come could not */
	| { refused: "busy" | "no-helper" };

export interface BringOptions {
	language: Language;
	/** Where the bot writes about its songs */
	textChannel: Channel | null;
	/** Called before the wait for a helper, which may take a while */
	beforeWait?: () => Promise<unknown>;
}

/**
 * Bring a bot to a voice channel, with no music yet: the one already there,
 * a helper if the main bot is in another channel, or else the main bot, which
 * leaves another channel only when it has nothing on there. Behind /join, the
 * right-click Join and the dashboard's join button.
 */
export function bringBot(client: CustomClient, channel: VoiceBasedChannel, options: BringOptions): Promise<Brought> {
	// In the scope of the channel, "the server's player" is that of the bot there
	return withVoiceScope({ guildId: channel.guild.id, channelId: channel.id }, () => bring(client, channel, options));
}

async function bring(
	client: CustomClient,
	channel: VoiceBasedChannel,
	{ language, textChannel, beforeWait }: BringOptions,
): Promise<Brought> {
	const { guild } = channel;
	// The main bot is busy in another channel: send a helper bot here.
	if (needsHelper(guild, channel.id) && helperAvailable(client, guild.id, channel.id)) {
		await beforeWait?.();
		let connection: VoiceHandle;
		try {
			connection = await callHelper(client, channel);
		} catch {
			return { refused: "no-helper" };
		}
		getAudioPlayer(client, guild.id, textChannel, language);
		return { connection };
	}

	const existingPlayer = getAudioPlayer(client, guild.id, null, language, { createPlayer: false });
	const existingConnection = getConnection(guild.id);
	if (existingConnection && existingPlayer && (existingPlayer.isPlaying || existingPlayer.queue.length > 0)) {
		return { refused: "busy" };
	}
	const helper = helperConnectionIn(guild.id, channel.id);
	if (helper) {
		// An idle helper already sits here: keep it.
		claimHelper(guild.id, channel.id);
		getAudioPlayer(client, guild.id, textChannel, language);
		return { connection: helper };
	}
	if (existingPlayer) existingConnection?.destroy();
	const connection = joinVoice(channel, guild);
	const player = existingPlayer ?? getAudioPlayer(client, guild.id, textChannel, language);
	if (player) connection.subscribe(player);
	return { connection };
}

/** Whether a bot can be sent to this channel and heard there: a stage would take it in as audience. */
export function takesBot(channel: GuildBasedChannel): channel is VoiceChannel {
	return channel.type === ChannelType.GuildVoice && channel.joinable;
}

/** The connection of the bot in a voice channel, or on its way into it: a helper's before the main bot's, as for commands. */
export function botIn(guildId: string, channelId: string): VoiceHandle | undefined {
	const helper = helperConnectionIn(guildId, channelId);
	if (helper) return helper;
	const main = withoutVoiceScope(() => getConnection(guildId));
	const at = main && ("channelId" in main ? main.channelId : main.joinConfig.channelId);
	return at === channelId ? main : undefined;
}
