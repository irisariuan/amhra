/**
 * 24/7 mode: when the bot stays in voice, when it goes back to its channel,
 * and when it starts the radio by itself.
 *
 * A server turns it on in the dashboard (lib/serverSettingPlan.ts, `alwaysOn`)
 * and may pick a channel for it (`alwaysOnChannel`). The rules:
 *
 *   - In the 24/7 channel, or anywhere when no channel is picked, the bot
 *     never leaves for being idle or alone.
 *   - Somewhere else, the normal leave rules apply, and once it has left it
 *     goes back to the 24/7 channel.
 *   - It also goes there when the mode is switched on, when the channel is
 *     changed, and when the bot starts. Someone who sends it away with /leave
 *     or Discord's Disconnect is obeyed: it stays out until one of those.
 *   - While people are listening and nothing plays, the radio picks a song.
 *     A pause is left alone, and so is a radio a member turned off.
 *
 * Kept free of discord.js and the player so it can be tested directly;
 * lib/voice/alwaysOn.ts reads the live state and acts on the answer.
 */

/** Whether the bot keeps its seat whatever the leave timers say. */
export function keepsSeat(on: boolean, channelId: string | null, seatedIn: string | null) {
	return on && (!channelId || seatedIn === channelId);
}

export interface SeatState {
	on: boolean;
	/** The 24/7 channel, or null for "wherever it is" */
	channelId: string | null;
	/** The mode as last seen: the channel, "" for none, or null when it was off */
	seen: string | null;
	/** Waiting to go back to the 24/7 channel */
	pending: boolean;
	/** The main bot has a voice connection in this server */
	connected: boolean;
	/** Where Discord shows the main bot seated, connection or not */
	seatedIn: string | null;
}

export interface SeatPlan {
	seen: string | null;
	pending: boolean;
	/** The channel to join now, if any */
	join: string | null;
	/** The mode was just switched on or moved: turn the radio on */
	arm: boolean;
}

export function planSeat(state: SeatState): SeatPlan {
	if (!state.on) return { seen: null, pending: false, join: null, arm: false };
	const now = state.channelId ?? "";
	const changed = state.seen !== now;
	const pending = state.pending || changed;
	// Seated with no connection behind it (a restart, or a session that
	// dropped): sit down properly again where it is meant to be.
	const stranded = !state.connected && !!state.seatedIn;
	let join: string | null = null;
	if (!state.connected) {
		if (state.channelId) {
			// Only when the bot is free: a session in another channel ends
			// first, under the normal leave rules, and then it comes back.
			if (pending || state.seatedIn === state.channelId) join = state.channelId;
		} else if (stranded) {
			join = state.seatedIn;
		}
	}
	return { seen: now, pending: pending && !join, join, arm: changed };
}

export interface RadioState {
	/** Some queue plays, waits out a gap, or is paused */
	active: boolean;
	/** Something is scheduled to cut in */
	scheduled: boolean;
	/** Humans in the bot's channel; null when unknown */
	listeners: number | null;
	/** The radio is on for this session */
	radio: boolean;
	/** A start is already under way */
	starting: boolean;
	/** No new try before this, after one found nothing */
	retryAt: number;
	now: number;
}

/** Whether to start the radio by itself now. */
export function shouldStartRadio(state: RadioState) {
	return (
		!state.active &&
		!state.scheduled &&
		!state.starting &&
		state.radio &&
		(state.listeners ?? 0) > 0 &&
		state.now >= state.retryAt
	);
}

/** How long to wait after the radio found nothing to play (no listening history yet). */
export const RADIO_RETRY_MS = 5 * 60 * 1000;
