import type { CustomAudioPlayer } from "../custom";

/**
 * The helpers' players, by connection name (`<guild>/<helper>`, see
 * lib/voice/native.ts `helperKey`). The main bot's stay in `client.player`,
 * keyed by guild, where everything that predates helpers looks for them.
 *
 * Only types are imported, so the player and the voice bridge can both reach
 * this without a cycle.
 */
export const helperPlayers = new Map<string, CustomAudioPlayer>();

const goneListeners = new Set<(key: string) => void>();

/** Hear, by connection name, of every helper that leaves its channel, however it left. */
export function onHelperGone(listener: (key: string) => void) {
	goneListeners.add(listener);
}

/** A helper is out of its channel: what waited on its seat goes with it. */
export function helperGone(key: string) {
	for (const listener of goneListeners) listener(key);
}

/** Whether this is a helper's player whose helper has left since. */
export function helperHasLeft(player: CustomAudioPlayer) {
	return !!player.helper && helperPlayers.get(player.voiceKey) !== player;
}
