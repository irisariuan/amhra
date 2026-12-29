/**
 * A small time-limited cache for slow lookups that many callers repeat.
 *
 * Two things set it apart from a plain map:
 *
 * - **Callers asking at the same moment share one lookup.** The dashboard,
 *   the radio and a slash command can all ask about the same video within a
 *   few milliseconds; without this, each would start its own request to
 *   YouTube or Discord before the first answer is stored.
 * - **It has a size limit.** The oldest entry goes first, so a bot that runs
 *   for months does not keep every video it ever saw.
 *
 * A failed lookup is not stored, so the next caller tries again.
 */
export class Memo<K, V> {
	private readonly entries = new Map<K, { at: number; value: V }>();
	private readonly pending = new Map<K, Promise<V>>();

	constructor(
		/** How long results are kept, or a function that says so for each */
		private readonly ttlMs: number | ((value: V) => number),
		private readonly maxEntries: number,
		/** Results this returns true for are handed back but not kept */
		private readonly skip: (value: V) => boolean = () => false,
	) {}

	get(key: K, load: () => Promise<V>, now = Date.now()): Promise<V> {
		const hit = this.entries.get(key);
		if (hit) {
			if (this.fresh(hit, now)) return Promise.resolve(hit.value);
			this.entries.delete(key);
		}
		const waiting = this.pending.get(key);
		if (waiting) return waiting;

		const loading = load().then(
			(value) => {
				// delete() or clear() ran while loading: the result may be stale
				if (this.pending.get(key) === loading) {
					this.pending.delete(key);
					if (!this.skip(value)) this.set(key, value, now);
				}
				return value;
			},
			(error) => {
				if (this.pending.get(key) === loading) this.pending.delete(key);
				throw error;
			},
		);
		this.pending.set(key, loading);
		return loading;
	}

	private fresh({ at, value }: { at: number; value: V }, now: number) {
		return now - at < (typeof this.ttlMs === "number" ? this.ttlMs : this.ttlMs(value));
	}

	/** The stored value, if there is one still fresh; never starts a lookup. */
	peek(key: K, now = Date.now()): V | undefined {
		const hit = this.entries.get(key);
		return hit && this.fresh(hit, now) ? hit.value : undefined;
	}

	set(key: K, value: V, now = Date.now()) {
		// Re-inserting moves the key to the end, so the first key is the oldest
		this.entries.delete(key);
		this.entries.set(key, { at: now, value });
		while (this.entries.size > this.maxEntries) {
			const oldest = this.entries.keys().next().value as K;
			this.entries.delete(oldest);
		}
	}

	delete(key: K) {
		this.entries.delete(key);
		this.pending.delete(key);
	}

	clear() {
		this.entries.clear();
		this.pending.clear();
	}

	get size() {
		return this.entries.size;
	}
}
