/**
 * A reply that is shown while the model is still writing it: sent as soon as
 * there is something to show, then edited as more comes, and edited once more
 * to the finished answer.
 *
 * Discord allows only a few edits to messages in a channel every few
 * seconds, so the message is edited at most once every {@link EDIT_EVERY_MS},
 * to whatever has been written by then; what comes in between is not lost,
 * only shown with the next edit. Sending and edits happen one at a time, in
 * order. If one fails, the rest of the stream is not shown, and the finished
 * answer is written over it, or sent anew.
 *
 * Kept apart from Discord, so it can be tested: `io` does the sending.
 */

/** How often the message is edited while the answer is written. */
export const EDIT_EVERY_MS = 1200;

export interface ReplyIO<M> {
	send(content: string): Promise<M>;
	edit(message: M, content: string): Promise<unknown>;
	remove(message: M): Promise<unknown>;
}

export class ReplyStream<M> {
	private message: M | null = null;
	/** What the message says now. */
	private shown = "";
	/** What it should say next. */
	private wanted = "";
	private lastAt = Number.NEGATIVE_INFINITY;
	private timer: ReturnType<typeof setTimeout> | null = null;
	/** Sending and edits, one after another. */
	private queue: Promise<void> = Promise.resolve();
	/** No more of the stream is shown: finished, cancelled, or failed. */
	private stopped = false;
	/** Finished or cancelled: the message is no longer this stream's. */
	private closed = false;

	constructor(
		private readonly io: ReplyIO<M>,
		private readonly every = EDIT_EVERY_MS,
		private readonly now: () => number = Date.now,
	) {}

	/** Whether anything has been sent yet. */
	get started() {
		return this.message !== null;
	}

	/** Show `content` as the answer so far, as soon as Discord allows. */
	update(content: string) {
		if (this.stopped || !content) return;
		this.wanted = content;
		if (this.timer) return;
		const wait = Math.max(0, this.lastAt + this.every - this.now());
		this.timer = setTimeout(() => {
			this.timer = null;
			this.queue = this.queue.then(() => this.flush());
		}, wait);
	}

	/**
	 * Show the finished answer, `content`, in the message: the message, or
	 * null when nothing was sent, or it could not be changed (it is then
	 * taken away, and the caller sends the answer itself).
	 */
	async finish(content: string): Promise<M | null> {
		if (this.closed) return null;
		this.closed = true;
		this.stop();
		await this.queue;
		const message = this.message;
		if (!message) return null;
		if (content === this.shown) return message;
		try {
			await this.io.edit(message, content);
			return message;
		} catch {
			await this.io.remove(message).catch(() => {});
			return null;
		}
	}

	/** The answer turned out not to be words to show: take the message away. */
	async cancel() {
		if (this.closed) return;
		this.closed = true;
		this.stop();
		await this.queue;
		if (this.message) await this.io.remove(this.message).catch(() => {});
	}

	private stop() {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	private async flush() {
		if (this.closed || this.wanted === this.shown) return;
		const content = this.wanted;
		this.lastAt = this.now();
		try {
			if (this.message) await this.io.edit(this.message, content);
			else this.message = await this.io.send(content);
			this.shown = content;
		} catch {
			this.stopped = true;
		}
	}
}
