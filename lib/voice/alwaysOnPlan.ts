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
	/** The seat the last sweep saw with no connection behind it, if any */
	strandedIn: string | null;
}

export interface SeatPlan {
	seen: string | null;
	pending: boolean;
	/** The channel to join now, if any */
	join: string | null;
	/** The mode was just switched on or moved: turn the radio on */
	arm: boolean;
	/** The seat seen with no connection behind it, carried to the next sweep */
	strandedIn: string | null;
}

export function planSeat(state: SeatState): SeatPlan {
	if (!state.on) return { seen: null, pending: false, join: null, arm: false, strandedIn: null };
	const now = state.channelId ?? "";
	const changed = state.seen !== now;
	const pending = state.pending || changed;
	// Seated with no connection behind it (a restart, or a session that
	// dropped): sit down properly again where it is meant to be.
	const strandedIn = !state.connected ? state.seatedIn : null;
	// Right after /leave or Disconnect, Discord may still show the old seat
	// until its voice state update arrives: only a seat seen stranded on two
	// sweeps in a row is sat down in again, so a leave is never undone.
	const stranded = !!strandedIn && strandedIn === state.strandedIn;
	let join: string | null = null;
	if (!state.connected) {
		if (state.channelId) {
			// Only when the bot is free: a session in another channel ends
			// first, under the normal leave rules, and then it comes back.
			if (pending || (stranded && state.seatedIn === state.channelId)) join = state.channelId;
		} else if (stranded) {
			join = state.seatedIn;
		}
	}
	return { seen: now, pending: pending && !join, join, arm: changed, strandedIn: join ? null : strandedIn };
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

export interface QuietState {
	/** The radio is on for this session */
	radio: boolean;
	/** Something is playing, not paused */
	playing: boolean;
	/** Every song waiting in the queue is one the radio picked */
	onlyRadioQueued: boolean;
}

/**
 * 24/7 mode keeps the bot in a channel nobody is in: whether to stop the
 * radio there rather than stream to nobody (and write it all into the
 * server's listening history). It starts again once someone joins. Songs a
 * person queued are left to play out.
 */
export function shouldQuietRadio(state: QuietState) {
	return state.radio && state.playing && state.onlyRadioQueued;
}

/** How long to wait after the radio found nothing to play (no listening history yet). */
export const RADIO_RETRY_MS = 5 * 60 * 1000;
