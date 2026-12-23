import { type Client, type GuildMember, RESTJSONErrorCodes } from "discord.js";
import { Memo } from "./memo";

/**
 * Members as Discord has them now, for a minute. The bot's own copy is not
 * enough: Discord does not tell it of a role given or taken away, or of a
 * member who left.
 */
const freshMembers = new Memo<string, GuildMember | null>(60_000, 1000);

/** Someone as a member of a server, null when they are not one. Throws when Discord can't say. */
export function memberNow(client: Client, guildId: string, discordId: string) {
	return freshMembers.get(`${guildId}/${discordId}`, async () => {
		const guild = client.guilds.cache.get(guildId);
		if (!guild) return null;
		try {
			return await guild.members.fetch({ user: discordId, force: true });
		} catch (error) {
			const { code } = error as { code?: unknown };
			if (code === RESTJSONErrorCodes.UnknownMember || code === RESTJSONErrorCodes.UnknownUser) return null;
			throw error;
		}
	});
}

/** The same, but as the bot last saw them when Discord can't say. */
export function memberNowOrLast(client: Client, guildId: string, discordId: string): Promise<GuildMember | null> {
	return memberNow(client, guildId, discordId).catch(
		() => client.guilds.cache.get(guildId)?.members.cache.get(discordId) ?? null,
	);
}
