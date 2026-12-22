import type { VoiceConnection } from "@discordjs/voice";
import type { NativeConnection } from "./native";

/**
 * Tells 24/7 mode that a bot lost its place in a voice channel, and why. On its
 * own so the voice code can say so without importing lib/voice/alwaysOn.ts,
 * which is built on it.
 */

export interface SeatLoss {
	guildId: string;
	/** The channel it was in */
	channelId: string;
	/**
	 * connection: its own voice connection, process or login went
	 * disconnect: someone disconnected it in Discord
	 * move: someone moved it to another channel
	 * leave: someone asked it to go, with /disconnect or on the dashboard
	 */
	cause: "connection" | "disconnect" | "move" | "leave";
	/** The main bot, not a helper */
	main: boolean;
}

let listener: (loss: SeatLoss) => void = () => {};

export function onSeatLost(listen: (loss: SeatLoss) => void) {
	listener = listen;
}

export function seatLost(loss: SeatLoss) {
	listener(loss);
}

/** Someone asked the bot behind this connection to go. */
export function sentAway(connection: VoiceConnection | NativeConnection) {
	const native = "channelId" in connection;
	const channelId = native ? connection.channelId : connection.joinConfig.channelId;
	const guildId = native ? connection.guildId : connection.joinConfig.guildId;
	if (channelId) seatLost({ guildId, channelId, cause: "leave", main: !(native && connection.helper) });
}
