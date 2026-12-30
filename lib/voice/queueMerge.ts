/**
 * A queue someone put in another order, while others changed it too.
 *
 * The dashboard sends the whole queue back after a drag. By then a song may
 * have been added, taken out or started by someone else, and saving what was
 * sent as it is would undo that: the added song gone, the started one back.
 *
 * Kept free of imports, so it is testable without the player.
 */

interface Queued {
	url: string;
}

const count = (items: readonly string[]) => {
	const counts = new Map<string, number>();
	for (const url of items) counts.set(url, (counts.get(url) ?? 0) + 1);
	return counts;
};

/**
 * `now` with the change from `before` to `sent` made on it.
 *
 *   before   the links of the queue as the person saw it when they changed it
 *   sent     the queue as they left it
 *   now      the queue as it is
 *   keepNew  whether songs in `sent` that they did not see in the queue are added
 *
 * What left the queue meanwhile stays out, and what came in stays: at the end
 * if that is where it was put, otherwise after the song it was put after. The
 * same song can be in the queue more than once; its copies are told apart by
 * their order.
 */
export function mergeQueue<T extends Queued>(
	before: readonly string[],
	sent: readonly T[],
	now: readonly T[],
	keepNew: boolean,
): T[] {
	const seen = count(before);
	// The songs they saw that are still here, and those that came since
	const left = new Map(seen);
	const known = new Map<string, T[]>();
	const added = new Set<T>();
	for (const item of now) {
		const copies = left.get(item.url) ?? 0;
		if (copies > 0) {
			left.set(item.url, copies - 1);
			known.set(item.url, [...(known.get(item.url) ?? []), item]);
		} else added.add(item);
	}

	// `left` now counts the copies gone since. Songs leave from the front.
	const merged: T[] = [];
	for (const item of sent) {
		const unseen = seen.get(item.url) ?? 0;
		if (unseen <= 0) {
			if (keepNew) merged.push(item);
			continue;
		}
		seen.set(item.url, unseen - 1);
		const gone = left.get(item.url) ?? 0;
		if (gone > 0) {
			left.set(item.url, gone - 1);
			continue;
		}
		const here = known.get(item.url)?.shift();
		if (here) merged.push(here);
	}

	let end = now.length;
	while (end > 0 && added.has(now[end - 1] as T)) end--;
	for (let i = 0; i < end; i++) {
		const item = now[i] as T;
		if (!added.has(item)) continue;
		let at = 0;
		for (let j = i - 1; j >= 0; j--) {
			const found = merged.indexOf(now[j] as T);
			if (found < 0) continue;
			at = found + 1;
			break;
		}
		merged.splice(at, 0, item);
	}
	merged.push(...now.slice(end));
	return merged;
}
