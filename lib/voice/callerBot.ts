import type { Guild, VoiceBasedChannel } from "discord.js";
import type { CustomClient } from "../custom";
import { runningFleet } from "../fleet/fleet";
import type { Language } from "../interaction";
import { languageText } from "../language";
import { logger } from "../log/logger";
import { callHelper, claimHelper, helperAvailable, voiceReachable } from "./alwaysOn";
import { getBotVoiceChannel, getConnection, needsHelper } from "./core";

const log = logger("commands");

export type CallerBot =
	| { refusal: string }
	| {
			/** No bot is here yet, and the main one is in another channel: a helper comes */
			wantsHelper: boolean;
			/** Bring a helper, if one is needed by now. False when none could come. */
			bring: () => Promise<boolean>;
	  };

/**
 * The bot for a command that starts music in the caller's channel: the one
 * already there, the main bot if it is free, or else a helper. A refusal says
 * why there is none.
 *
 * Asked before the command awaits anything, so the helper here is not lent
 * away meanwhile; `bring` may take a while, so the command defers its reply first.
 */
export function botForCaller(
	client: CustomClient,
	guild: Guild,
	channel: VoiceBasedChannel,
	language: Language,
): CallerBot {
	if (!voiceReachable(client, guild.id, channel.id)) return { refusal: languageText("voice_unavailable", language) };
	const botChannel = getBotVoiceChannel(guild, client);
	const wantsHelper = needsHelper(guild, channel.id);
	if (
		botChannel &&
		getConnection(guild.id) &&
		channel.id !== botChannel.id &&
		!(wantsHelper && helperAvailable(client, guild.id, channel.id))
	) {
		return {
			refusal: languageText(runningFleet()?.status().length ? "no_free_helper" : "not_same_voice", language),
		};
	}
	claimHelper(guild.id, channel.id);
	return {
		wantsHelper,
		bring: async () => {
			// Asked again: a search may have run since, and the bot that was here gone
			if (!needsHelper(guild, channel.id)) return true;
			try {
				await callHelper(client, channel);
				return true;
			} catch (error) {
				log.warn(`No helper could join channel ${channel.id}`, { guild: guild.id, error });
				return false;
			}
		},
	};
}
