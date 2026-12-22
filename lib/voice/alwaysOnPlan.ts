/**
 * 24/7 mode: when a bot stays in voice, when it goes back to its channel,
 * and when it starts the radio by itself.
 *
 * A server turns it on in the dashboard (lib/serverSettingPlan.ts, `alwaysOn`)
 * and may pick channels for it (`alwaysOnChannel`), as many as it has bots:
 * the main bot and the helpers added to it. The rules:
 *
 *   - A bot in a 24/7 channel never leaves for being idle or alone. With no
 *     channel picked, that is the main bot, anywhere.
 *   - Somewhere else, the normal leave rules apply, and once the main bot has
 *     left it goes back to the 24/7 channel it last held.
 *   - Each channel gets a bot when the mode is switched on, when the channel is
 *     added, and when the bot starts: the main bot takes the first if it is
 *     free, helpers the rest. One that lost its place in between
 *     goes back after the causes the server chose (`alwaysOnReturn`): by default
 *     a lost connection, but not a person sending it away or moving it.
 *   - While people are listening and nothing plays, the radio picks a song.
 *     A pause is left alone, and so is a radio a member turned off.
 *
 * Kept free of discord.js and the player so it can be tested directly;
 * lib/voice/alwaysOn.ts reads the live state and acts on the answer.
 */

/** Whether the main bot keeps its seat whatever the leave timers say. */
export function keepsSeat(on: boolean, channels: string[], seatedIn: string | null) {
	return on && (!channels.length || (seatedIn !== null && channels.includes(seatedIn)));
}

export interface SeatState {
	on: boolean;
	/** The 24/7 channels in the order picked; none for "wherever the main bot is" */
	channels: string[];
	/** The channels as last seen, or null when the mode was off */
	seen: string[] | null;
	/** Channels waiting for a bot */
	wanted: string[];
	/** The main bot has a voice connection in this server */
	connected: boolean;
	/** The channel that connection is for */
	connectedTo: string | null;
	/** Where Discord shows the main bot seated, connection or not */
	seatedIn: string | null;
	/** The seat the last sweep saw with no connection behind it, if any */
	strandedIn: string | null;
	/** Channels a helper sits in, or is on its way to */
	helpersIn: string[];
	/** Those of them a helper is only on its way to: its join may still fail */
	helpersGoing: string[];
	/** Whether the main bot can join and be heard in a channel */
	reachable: (channelId: string) => boolean;
}

export interface SeatPlan {
	seen: string[] | null;
	/** Still waiting for a bot, those in `send` or with a helper on its way included until it is seated */
	wanted: string[];
	/** The channel the main bot joins now, if any */
	join: string | null;
	/** The channels to send a helper to now */
	send: string[];
	/** Channels just switched on: the radio of a bot already there goes on */
	arm: string[];
	/** The same for the main bot, wherever it is */
	armMain: boolean;
	/** The seat seen with no connection behind it, carried to the next sweep */
	strandedIn: string | null;
}

export function planSeats(state: SeatState): SeatPlan {
	if (!state.on) {
		return { seen: null, wanted: [], join: null, send: [], arm: [], armMain: false, strandedIn: null };
	}
	const { channels, seen, seatedIn, connected } = state;
	const added = channels.filter((id) => !seen?.includes(id));
	const covered = new Set(state.helpersIn);
	if (connected && state.connectedTo) covered.add(state.connectedTo);
	const asked = channels.filter((id) => state.wanted.includes(id) || added.includes(id));
	const waiting = asked.filter((id) => !covered.has(id));

	// Seated with no connection behind it (a restart, or a session that
	// dropped): sit down properly again where it is meant to be.
	const strandedIn = connected ? null : seatedIn;
	// Right after /leave or Disconnect, Discord may still show the old seat
	// until its voice state update arrives: only a seat seen stranded on two
	// sweeps in a row is sat down in again, so a leave is never undone.
	const stranded = !!strandedIn && strandedIn === state.strandedIn;
	let join: string | null = null;
	// Only when the main bot is free: a session in another channel ends first,
	// under the normal leave rules. Helpers may take the channels meanwhile.
	if (!connected) {
		const open = waiting.filter(state.reachable);
		if (seatedIn && open.includes(seatedIn)) join = seatedIn;
		else if (stranded && keepsSeat(true, channels, strandedIn) && !covered.has(strandedIn)) join = strandedIn;
		else join = open[0] ?? null;
	}
	const send = waiting.filter((id) => id !== join);
	return {
		seen: [...channels],
		wanted: asked.filter((id) => send.includes(id) || state.helpersGoing.includes(id)),
		join,
		send,
		arm: added,
		armMain: seen === null || (!channels.length && seen.length > 0),
		strandedIn: join ? null : strandedIn,
	};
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

/** How long a main bot that was moved sits idle before it goes back: a song may still be loading. */
export const TAKE_BACK_IDLE_MS = 60_000;

/** The longest wait before sending a helper to the same channel again. */
export const HELPER_RETRY_MS = 5 * 60 * 1000;

/**
 * How long to wait before sending a helper again to a channel, after this many
 * failures in a row: at once the first time, then a minute, doubling.
 */
export function helperRetryMs(failures: number) {
	return failures < 2 ? 0 : Math.min(HELPER_RETRY_MS, 60_000 * 2 ** (failures - 2));
}
