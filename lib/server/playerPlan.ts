/**
 * The pure half of who may open which player from the dashboard
 * (playerAccess.ts). A server has one player per bot in voice: the main
 * bot's, and each helper's. Members get the one in the voice channel they are
 * in; opening the others takes a DJ, an admin, or a role with the "players"
 * flag, and being able to see their channels in Discord.
 */

/** Which bot's player: the main bot's when no helper is named. */
export interface PlayerRef {
	guildId: string;
	helperId?: string;
}

const PLAYER_ID = /^(\d{15,21})(?:\.([\w-]{1,64}))?$/;

/** Reads a player's name on the dashboard: `<server>` for the main bot's, `<server>.<helper>` for a helper's. */
export function parsePlayerId(value: unknown): PlayerRef | null {
	const match = typeof value === "string" ? PLAYER_ID.exec(value) : null;
	if (!match) return null;
	return match[2] ? { guildId: match[1]!, helperId: match[2] } : { guildId: match[1]! };
}

export function playerId({ guildId, helperId }: PlayerRef) {
	return helperId ? `${guildId}.${helperId}` : guildId;
}

/** What someone may open in one server. */
export interface PlayerAccess {
	/** Every player there, in any channel they can see */
	any: boolean;
	/** The voice channel they are in there */
	channelId: string | null;
	/** Whether Discord hides a channel from them; left out, none is */
	hides?: (channelId: string) => boolean;
	/**
	 * The main bot's player whatever its channel: a link from before links
	 * noted whom they were for, so whose channel to look for is not known.
	 */
	main?: boolean;
}

/** Whether someone may open the player of this bot, which is in `channelId`. */
export function mayOpen(access: PlayerAccess | null, ref: PlayerRef, channelId: string | null): boolean {
	if (!access) return false;
	if (access.main && !ref.helperId) return true;
	if (channelId === null) return access.any;
	return channelId === access.channelId || (access.any && !access.hides?.(channelId));
}

/**
 * Whether someone may send a bot to this voice channel: to the one they are
 * in, and with the right to open every player, to any they may join themselves.
 */
export function mayBring(access: PlayerAccess | null, channelId: string, mayEnter: boolean): boolean {
	if (!access) return false;
	return access.channelId === channelId || (access.any && mayEnter);
}
