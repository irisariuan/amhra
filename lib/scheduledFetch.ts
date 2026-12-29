/**
 * Asking another service no faster than it allows. Each service gets a
 * {@link ScheduledFetcher} with its own limits: its requests wait in one line,
 * what someone is waiting for first, and are sent in short bursts that keep to
 * an average. A refused request is sent again, and a service that fails is left
 * alone for a while.
 *
 * It holds no answers: whoever asks keeps what it learns.
 */

/** Why a service turned a request away: it has too much to do, or we ask too fast. */
export type Refusal = "busy" | "too-fast";

export interface FetchLimits {
	/** The pace over time: one request in this many ms. */
	averageMs: number;
	/** How many may go out ahead of that pace, after a quiet time. 1 for no bursts. */
	burst: number;
	/** Least time between two requests, also in a burst. */
	gapMs: number;
	/** How long one answer may take. */
	timeoutMs: number;
	/** How often one request is sent in all, while it is turned away for being busy. */
	tries: number;
	/** After a failed job, how long to leave the service alone: longer each time in a row. */
	backoffMs: number[];
	/** Most requests that wait with nobody waiting for them; the oldest go first. */
	maxWaiting: number;
	/** Sent with every request. */
	headers?: Record<string, string>;
	/** Whether an answer is a refusal, and why. Without it: 429 is too fast, 503 is busy. */
	refusal?(response: Response): Refusal | null;
}

/** Sends one request in its turn. A refusal is only returned after the last try. */
export type ScheduledFetch = (url: string, redirect?: RequestRedirect) => Promise<Response>;

/** After a refusal that does not say how long to wait. */
const RETRY_MS = 1_000;
/** A service that asks for a longer wait than this is taken at its word only up to here. */
const MAX_RETRY_MS = 10 * 60_000;
/** How often a request is sent while we ask too fast; then its job fails, and the service is left alone. */
const TOO_FAST_TRIES = 3;
/** After "too fast", how long to go without bursts. */
const NO_BURST_MS = 10 * 60_000;

interface Job {
	/** Its place in line: a request sent again keeps it. */
	place: number;
	urgent: boolean;
	done: Promise<void>;
}

interface Turn {
	job: Job;
	go(): void;
	drop(): void;
}

/** Thrown inside a job whose request is not going to be sent. */
class Dropped extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function usualRefusal({ status }: Response): Refusal | null {
	return status === 429 ? "too-fast" : status === 503 ? "busy" : null;
}

/** The wait a `Retry-After` header asks for, in seconds or as a date. */
function retryAfterMs(response: Response): number {
	const header = response.headers.get("retry-after")?.trim();
	if (!header) return RETRY_MS;
	const ms = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
	return Number.isNaN(ms) ? RETRY_MS : Math.min(Math.max(ms, 0), MAX_RETRY_MS);
}

export class ScheduledFetcher {
	private readonly jobs = new Map<string, Job>();
	private line: Turn[] = [];
	private places = 0;
	private sending = false;
	/** Requests that may go out now; grows back at the average pace. */
	private left: number;
	private countedAt = Date.now();
	private nextAt = 0;
	private noBurstUntil = 0;
	/** Times in a row that it was "too fast", and when that was last said. */
	private tooFast = 0;
	private tooFastAt = 0;
	private failures = 0;
	private quietUntil = 0;

	/** `onError` is told of each failed job, `onTooFast` of the first "too fast" in a row. */
	constructor(
		private readonly limits: FetchLimits,
		private readonly onError: (error: unknown) => void = () => {},
		private readonly onTooFast: (response: Response) => void = () => {},
	) {
		this.left = limits.burst;
	}

	/**
	 * Do a job that asks the service, once: the same key while it is under way
	 * is the same job. Resolves when it is over, also when it failed, was
	 * dropped from a full line, or was not started because the service is left
	 * alone.
	 */
	schedule(key: string, urgent: boolean, run: (fetch: ScheduledFetch) => Promise<void>): Promise<void> {
		const same = this.jobs.get(key);
		if (same) {
			same.urgent ||= urgent;
			return same.done;
		}
		if (Date.now() < this.quietUntil) return Promise.resolve();
		const job: Job = { place: this.places++, urgent, done: Promise.resolve() };
		this.jobs.set(key, job);
		job.done = this.perform(job, run).finally(() => {
			if (this.jobs.get(key) === job) this.jobs.delete(key);
		});
		return job.done;
	}

	/** Forget what is waiting and every limit reached so far. For tests. */
	reset() {
		this.dropWaiting();
		this.jobs.clear();
		this.left = this.limits.burst;
		this.nextAt = this.noBurstUntil = this.tooFast = this.tooFastAt = this.failures = this.quietUntil = 0;
	}

	private async perform(job: Job, run: (fetch: ScheduledFetch) => Promise<void>) {
		try {
			await run((url, redirect = "follow") => this.send(job, url, redirect));
			// One that was under way when another failed says nothing of now
			if (Date.now() >= this.quietUntil) this.failures = 0;
		} catch (error) {
			if (error instanceof Dropped) return;
			this.onError(error);
			// Requests of one burst fail together: that is one failure
			if (Date.now() < this.quietUntil) return;
			const { backoffMs } = this.limits;
			this.quietUntil = Date.now() + (backoffMs[Math.min(this.failures, backoffMs.length - 1)] ?? 0);
			this.failures++;
			// From here the backoff grows instead
			this.tooFast = 0;
			this.dropWaiting();
		}
	}

	private async send(job: Job, url: string, redirect: RequestRedirect): Promise<Response> {
		const { headers, timeoutMs, tries, refusal = usualRefusal } = this.limits;
		let tooFast = 0;
		for (let sent = 1; ; sent++) {
			await this.turn(job);
			const sentAt = Date.now();
			const response = await fetch(url, { redirect, headers, signal: AbortSignal.timeout(timeoutMs) });
			const refused = refusal(response);
			if (!refused) {
				if (sentAt >= this.tooFastAt) this.tooFast = 0;
				return response;
			}
			this.holdBack(refused, response, sentAt);
			if (refused === "too-fast") tooFast++;
			// Another job failed meanwhile: the service is left alone, by this one too
			const quiet = Date.now() < this.quietUntil;
			if (!quiet && (sent >= tries || tooFast >= TOO_FAST_TRIES)) return response;
			await response.body?.cancel();
			if (quiet) throw new Dropped();
		}
	}

	/** A refusal is for everything in line, not only for the request that got it. */
	private holdBack(refused: Refusal, response: Response, sentAt: number) {
		const now = Date.now();
		let waitMs = retryAfterMs(response);
		if (refused === "too-fast") {
			// Those sent before the first refusal came back are refused with it: that is one time
			if (sentAt >= this.tooFastAt) this.tooFast++;
			if (this.tooFast === 1 && sentAt >= this.tooFastAt) this.onTooFast(response);
			this.tooFastAt = now;
			waitMs = Math.min(Math.max(waitMs, RETRY_MS) * 2 ** (this.tooFast - 1), MAX_RETRY_MS);
			this.noBurstUntil = now + NO_BURST_MS;
			this.left = 0;
			this.countedAt = now;
		}
		this.nextAt = Math.max(this.nextAt, now + waitMs);
	}

	/** Resolves when this job may send a request. */
	private turn(job: Job): Promise<void> {
		return new Promise((resolve, reject) => {
			this.line.push({ job, go: resolve, drop: () => reject(new Dropped()) });
			const idle = this.line.filter((turn) => !turn.job.urgent);
			if (idle.length > this.limits.maxWaiting) {
				const oldest = idle.reduce((a, b) => (b.job.place < a.job.place ? b : a));
				this.line = this.line.filter((turn) => turn !== oldest);
				oldest.drop();
			}
			void this.sendLine();
		});
	}

	private async sendLine() {
		if (this.sending) return;
		this.sending = true;
		while (this.line.length) {
			const wait = this.waitMs();
			// Then look again: a refusal may have come in meanwhile
			if (wait > 0) {
				await sleep(wait);
				continue;
			}
			// Chosen only now, so that something urgent goes ahead of what came before it
			const next = this.line.reduce((a, b) => {
				if (a.job.urgent !== b.job.urgent) return a.job.urgent ? a : b;
				return b.job.place < a.job.place ? b : a;
			});
			this.line = this.line.filter((turn) => turn !== next);
			this.left--;
			this.nextAt = Date.now() + this.limits.gapMs;
			next.go();
		}
		this.sending = false;
	}

	/** How long until the next request may go. */
	private waitMs(): number {
		const { averageMs, burst } = this.limits;
		const now = Date.now();
		const most = now < this.noBurstUntil ? 1 : burst;
		this.left = Math.min(most, this.left + Math.max(0, now - this.countedAt) / averageMs);
		this.countedAt = now;
		return Math.ceil(Math.max(this.nextAt - now, (1 - this.left) * averageMs));
	}

	private dropWaiting() {
		for (const turn of this.line.splice(0)) turn.drop();
	}
}
