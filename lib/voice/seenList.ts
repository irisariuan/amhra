/**
 * What each number meant to the person who typed it.
 *
 * `/remove index` and its like name a song by its place in a list. The list
 * may move between Discord's suggestions and the command: a song starts, or
 * someone else takes one out, and the number then means another song. So the
 * list as it was suggested is kept for a moment, and the number is read by it.
 */

const seen = new Map<string, { ids: string[]; at: number }>();

/** A list shown longer ago than this says nothing about a number typed now. */
export const SEEN_MS = 2 * 60_000;
const MANY = 500;

const keyOf = (userId: string, list: string) => `${userId}:${list}`;

/** Note what someone is shown: `ids` in order, of the list named `list`. */
export function noteSeen(userId: string, list: string, ids: string[], now = Date.now()) {
	const key = keyOf(userId, list);
	seen.delete(key);
	seen.set(key, { ids, at: now });
	if (seen.size > MANY) {
		for (const [old, { at }] of seen) if (now - at > SEEN_MS) seen.delete(old);
	}
}

/**
 * Where the item someone means by `index` (from 0) is in the list now: at the
 * number itself when they were shown no list, or nothing moved. -1 when it is
 * gone.
 */
export function placeNow(userId: string, list: string, index: number, ids: readonly string[], now = Date.now()) {
	const key = keyOf(userId, list);
	const shown = seen.get(key);
	seen.delete(key);
	if (!shown || now - shown.at > SEEN_MS) return index;
	const meant = shown.ids[index];
	if (meant === undefined || ids[index] === meant) return index;
	return ids.indexOf(meant);
}
