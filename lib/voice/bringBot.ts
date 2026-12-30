import { type Channel, ChannelType, type GuildBasedChannel, type VoiceBasedChannel, type VoiceChannel } from "discord.js";
import type { CustomClient } from "../custom";
import { withoutVoiceScope, withVoiceScope } from "../fleet/scope";
import type { Language } from "../interaction";
import { callHelper, claimHelper, helperAvailable, voiceReachable } from "./alwaysOn";
import { getAudioPlayer, getConnection, joinVoice, needsHelper, type VoiceHandle } from "./core";
import { helperConnectionIn } from "./native";
import { extraQueues } from "./queues";
import { hasSchedule } from "./schedule";

export type Brought =
	| { connection: VoiceHandle }
	/**
	 * `busy`: the bot has music on and stays; `no-helper`: the helper that was to come could not;
	 * `no-voice`: the voice program is missing or not running
	 */
	| { refused: "busy" }
	| { refused: "no-voice" }
	| { refused: "no-helper"; error: unknown };

export interface BringOptions {
	language: Language;
	/** Where the bot writes about its songs */
	textChannel: Channel | null;
	/** Called before the wait for a helper, which may take a while */
	beforeWait?: () => Promise<unknown>;
	/** Leave the main bot where it is in use in any way (mainInUse), not only while queue 1 has music */
	sparing?: boolean;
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
	{ language, textChannel, beforeWait, sparing }: BringOptions,
): Promise<Brought> {
	const { guild } = channel;
	if (!voiceReachable(client, guild.id, channel.id)) return { refused: "no-voice" };
	// The main bot is busy in another channel: send a helper bot here.
	const taken = !!sparing && mainInUse(client, channel);
	if ((taken || needsHelper(guild, channel.id)) && helperAvailable(client, guild.id, channel.id)) {
		await beforeWait?.();
		let connection: VoiceHandle;
		try {
			connection = await callHelper(client, channel);
		} catch (error) {
			return { refused: "no-helper", error };
		}
		getAudioPlayer(client, guild.id, textChannel, language);
		return { connection };
	}

	if (taken) return { refused: "busy" };

	const existingPlayer = getAudioPlayer(client, guild.id, null, language, { createPlayer: false });
	const existingConnection = getConnection(guild.id);
	if (existingConnection && existingPlayer && (existingPlayer.busy || existingPlayer.adding || existingPlayer.queue.length > 0)) {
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
	const connection = joinVoice(channel);
	if (!existingPlayer) getAudioPlayer(client, guild.id, textChannel, language);
	return { connection };
}

/** Whether a bot can be sent to this channel and heard there: a stage would take it in as audience. */
export function takesBot(channel: GuildBasedChannel): channel is VoiceChannel {
	return channel.type === ChannelType.GuildVoice && channel.joinable;
}

/** The main bot's connection, and the channel it is for. */
export function mainSeat(guildId: string): { connection: VoiceHandle; channelId: string } | undefined {
	const connection = withoutVoiceScope(() => getConnection(guildId));
	if (!connection) return undefined;
	return { connection, channelId: connection.channelId };
}

/**
 * Whether taking the main bot to this channel would take something from
 * another: it has music on in any queue or a song scheduled there, or it is
 * still on its way there for someone else.
 */
function mainInUse(client: CustomClient, { guild, id }: VoiceBasedChannel) {
	const seat = mainSeat(guild.id);
	if (!seat || seat.channelId === id) return false;
	if (guild.members.me?.voice.channelId !== seat.channelId || hasSchedule(guild.id)) return true;
	const main = client.player.get(guild.id);
	return [...(main ? [main] : []), ...extraQueues(guild.id)].some(
		(queue) => queue.busy || queue.adding || queue.isPaused || queue.wait || queue.queue.length > 0,
	);
}

/** The connection of the bot in a voice channel, or on its way into it: a helper's before the main bot's, as for commands. */
export function botIn(guildId: string, channelId: string): VoiceHandle | undefined {
	const helper = helperConnectionIn(guildId, channelId);
	if (helper) return helper;
	const main = mainSeat(guildId);
	return main?.channelId === channelId ? main.connection : undefined;
}
