import type { QueueItem, RadioPick } from "../custom";
import type { FetchStage } from "./stallPlan";

/** What {@link Loading} needs of a queue's song. */
export type ToLoad = Pick<QueueItem, "url"> & Partial<QueueItem> & {
	/** The radio's own pick, to give back to it rather than to the queue. */
	fromRadio?: RadioPick;
};

/** The song a queue is getting ready to play, while nothing plays yet. */
export interface Loading {
	item: ToLoad;
	url: string;
	since: number;
	title: string | null;
	/** Whoever asked is told how it goes already, so the channel is not. */
	told: boolean;
	/** Tell whoever waits for it that it is not wanted any more. */
	drop: (queued: boolean) => void;
	/** What they were told. */
	dropped: LoadDropped | null;
}

/** As the dashboard gets it. */
export interface LoadingData {
	url: string;
	title: string | null;
	since: number;
	/** Null when nothing is known to be downloading */
	stage: FetchStage | null;
}

/**
 * The song is no longer wanted: it was skipped or stopped while it loaded, or
 * another one started first. `queued` when it was put back in the queue.
 */
export class LoadDropped extends Error {
	constructor(readonly queued: boolean) {
		super(queued ? "Another song started first" : "Skipped or stopped while loading");
		this.name = "LoadDropped";
	}
}
