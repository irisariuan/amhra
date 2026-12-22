import type { CustomAudioPlayer } from "../custom";
import { freeQueueNumber, MAX_QUEUES } from "./queuePlan";

/**
 * Each bot's queues past the first, by number, under the bot's name in the
 * voice bridge (the player's `voiceKey`): the guild for the main bot,
 * `<guild>/<helper>` for a helper.
 *
 * Queue 1 stays in `client.player` (a helper's in `helperPlayers`), where
 * everything that predates the others looks for it. Only the bookkeeping is here, with nothing but types imported,
 * so the player and the sidecar bridge can both reach it without a cycle.
 */
const extras = new Map<string, Map<number, CustomAudioPlayer>>();

/** The queues past the first of the bot named `key`, in number order. */
export function extraQueues(key: string): CustomAudioPlayer[] {
	const queues = extras.get(key);
	if (!queues) return [];
	return [...queues.values()].sort((a, b) => a.queueId - b.queueId);
}

/** Queue `n` of the bot named `key`, for any `n` above 1. */
export function findQueue(key: string, n: number): CustomAudioPlayer | undefined {
	return extras.get(key)?.get(n);
}

/** Every bot's queues past the first, for the sweep that ends their gaps. */
export function* allExtraQueues(): Generator<CustomAudioPlayer> {
	for (const queues of extras.values()) yield* queues.values();
}

/**
 * A new queue for the bot named `key`, made by `make` under `number`, or under the
 * lowest free number when that is left out. Null when the number is taken or
 * out of range, or the bot already has as many as it may.
 */
export function addQueue(
	key: string,
	number: number | undefined,
	make: (n: number) => CustomAudioPlayer,
) {
	let queues = extras.get(key);
	const n = number ?? freeQueueNumber(queues?.keys() ?? []);
	if (n === null || !Number.isInteger(n) || n < 2 || n > MAX_QUEUES || queues?.has(n)) return null;
	if (!queues) {
		queues = new Map();
		extras.set(key, queues);
	}
	const player = make(n);
	queues.set(n, player);
	return player;
}

/** Take a queue out of its bot's list. The caller closes it. */
export function removeQueue(player: CustomAudioPlayer) {
	const queues = extras.get(player.voiceKey);
	if (queues?.get(player.queueId) !== player) return false;
	queues.delete(player.queueId);
	if (!queues.size) extras.delete(player.voiceKey);
	return true;
}

/**
 * Drop all the queues past the first of the bot named `key`. `send` tells the sidecar too;
 * left off when its session is already gone.
 */
export function dropExtraQueues(key: string, { send = true } = {}) {
	for (const player of extraQueues(key)) {
		removeQueue(player);
		player.close({ send });
	}
}
