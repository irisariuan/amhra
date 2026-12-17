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
