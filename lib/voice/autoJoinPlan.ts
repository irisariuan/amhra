/**
 * Auto-join: which bot, if any, follows someone into a voice channel.
 *
 * The main bot goes when it is in no channel of the server. When it is in
 * another one it stays there, and a free helper goes instead. One bot per
 * channel: a channel that has one, or has one on its way, gets no other.
 *
 * Kept free of discord.js and the player so it can be tested directly;
 * lib/voice/autoJoin.ts reads the live state and acts on the answer.
 */

export interface FollowState {
	/** The channel someone joined */
	channelId: string;
	/**
	 * The main bot's channels in this server: the one Discord shows it in and
	 * the one its connection is for, which differ while it moves. Empty when it is free.
	 */
	mainIn: string[];
	/** Channels where the fleet has a helper seated */
	helpersIn: string[];
	/** Channels a helper was asked to go to; the fleet may not show its seat yet */
	helpersGoing: string[];
	/** Helpers in this server with no channel */
	freeHelpers: number;
	/** 24/7 channels waiting for a bot: helpers are kept for them first */
	awaiting: string[];
}

export function planFollow(state: FollowState): "main" | "helper" | null {
	const { channelId, mainIn, helpersIn, helpersGoing } = state;
	if (mainIn.includes(channelId) || helpersIn.includes(channelId) || helpersGoing.includes(channelId)) return null;
	if (!mainIn.length) return "main";
	// Each of these takes one of the free helpers, unless its helper is seated already
	const claimed = new Set([...helpersGoing, ...state.awaiting].filter((id) => id !== channelId && !helpersIn.includes(id)));
	return state.freeHelpers > claimed.size ? "helper" : null;
}
