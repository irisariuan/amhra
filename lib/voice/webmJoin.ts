/**
 * Puts the audio a browser's player was fed back together as one WebM file.
 *
 * The player hands its buffer pieces of a WebM file cut anywhere, repeats
 * parts after a jump, and starts over with a new header when it changes
 * quality. What comes out here is one header followed by every cluster once,
 * in time order, which is what the cache and its seek index read.
 */

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const TRACKS = 0x1654ae6b;
const CLUSTER = 0x1f43b675;
const TIMECODE = 0xe7;
const SIMPLE_BLOCK = 0xa3;
const BLOCK_GROUP = 0xa0;
const BLOCK = 0xa1;

/** More than this between two clusters is a hole, not rounding (ms) */
const MAX_GAP_MS = 250;
/** A cluster of audio is far below this; more means the bytes are not WebM */
const MAX_ELEMENT = 64 * 1024 * 1024;
/** A segment whose length is not known, since the clusters are not counted yet */
const OPEN_SEGMENT = Buffer.from("1853806701ffffffffffffff", "hex");

interface Element {
	id: number;
	/** Where its content starts */
	body: number;
	/** Where it ends, or null when it does not say */
	end: number | null;
}

/** The element at `at`, or null while its header is not all there */
function readElement(data: Buffer, at: number): Element | null {
	const first = data[at];
	if (first === undefined) return null;
	const idLength = Math.clz32(first) - 23;
	if (idLength > 4) throw new Error("not a WebM element");
	const sizeAt = at + idLength;
	const sizeByte = data[sizeAt];
	if (sizeByte === undefined) return null;
	const sizeLength = Math.clz32(sizeByte) - 23;
	if (sizeLength > 8) throw new Error("not a WebM size");
	const body = sizeAt + sizeLength;
	if (data.length < body) return null;
	let size = sizeByte & (0xff >> sizeLength);
	let unknown = size === 0xff >> sizeLength;
	for (let i = sizeAt + 1; i < body; i++) {
		size = size * 256 + data[i];
		unknown &&= data[i] === 0xff;
	}
	return { id: data.readUIntBE(at, idLength), body, end: unknown ? null : body + size };
}

interface Block {
	/** The SimpleBlock or BlockGroup, whole */
	bytes: Buffer;
	/** Where in it its time within the cluster is */
	timeAt: number;
	/** When it plays, in ms */
	ms: number;
}

/** The blocks of a cluster, and when it says it starts, in ms */
function readCluster(cluster: Buffer, body: number) {
	let start = 0;
	const blocks: Block[] = [];
	for (let at = body; at < cluster.length; ) {
		const child = readElement(cluster, at);
		if (!child || child.end === null) break;
		if (child.id === TIMECODE) {
			start = cluster.readUIntBE(child.body, Math.min(6, child.end - child.body));
		}
		const inner = child.id === BLOCK_GROUP ? readElement(cluster, child.body) : child;
		if (inner?.id === SIMPLE_BLOCK || inner?.id === BLOCK) {
			// The track number is itself variable length; the time follows it.
			const time = inner.body + Math.clz32(cluster[inner.body]) - 23;
			blocks.push({
				bytes: cluster.subarray(at, child.end),
				timeAt: time - at,
				ms: start + cluster.readInt16BE(time),
			});
		}
		at = child.end;
	}
	return { start, blocks };
}

/** A cluster of these blocks alone, starting with the first */
function buildCluster(blocks: Block[]): Buffer {
	const start = blocks[0].ms;
	const time = Buffer.from("e78400000000", "hex");
	time.writeUInt32BE(start, 2);
	const parts = blocks.map(({ bytes, timeAt, ms }) => {
		const copy = Buffer.from(bytes);
		copy.writeInt16BE(ms - start, timeAt);
		return copy;
	});
	const body = Buffer.concat([time, ...parts]);
	const head = Buffer.from("1f43b67500000000", "hex");
	head.writeUInt32BE(0x10000000 + body.length, 4);
	return Buffer.concat([head, body]);
}

export class WebmJoiner {
	private pending: Buffer = Buffer.alloc(0);
	private header: Buffer[] = [];
	private started = false;
	/** Time of the last block written, in ms; -1 before the first */
	private lastMs = -1;

	/** How far the joined file reaches, in ms */
	get endMs() {
		return Math.max(0, this.lastMs);
	}

	/** The player threw away the piece it was in the middle of */
	reset() {
		this.pending = Buffer.alloc(0);
	}

	/** Take one piece, and give back what can be added to the file */
	push(piece: Buffer): Buffer[] {
		// A new header means whatever was unfinished will never be finished.
		if (piece.length >= 4 && piece.readUInt32BE(0) === EBML) this.reset();
		this.pending = this.pending.length ? Buffer.concat([this.pending, piece]) : piece;
		const out: Buffer[] = [];
		let at = 0;
		for (;;) {
			const element = readElement(this.pending, at);
			if (!element) break;
			// The segment holds everything else, so step into it, not over it.
			if (element.id === SEGMENT) {
				at = element.body;
				continue;
			}
			if (element.end === null || element.end - at > MAX_ELEMENT) {
				throw new Error("a WebM element of unknown or absurd length");
			}
			if (element.end > this.pending.length) break;
			const bytes = this.pending.subarray(at, element.end);
			if (element.id === CLUSTER) out.push(...this.cluster(bytes, element.body - at));
			else if (!this.started) this.keepHeader(element.id, bytes);
			at = element.end;
		}
		// Copied, so a small remainder does not keep a large piece in memory.
		this.pending = Buffer.from(this.pending.subarray(at));
		return out;
	}

	private keepHeader(id: number, bytes: Buffer) {
		if (id === EBML) this.header = [Buffer.from(bytes), OPEN_SEGMENT];
		// The rest of a header points at places in the original file, which are
		// different ones here.
		else if (id === INFO || id === TRACKS) this.header.push(Buffer.from(bytes));
	}

	private cluster(bytes: Buffer, body: number): Buffer[] {
		const { start, blocks } = readCluster(bytes, body);
		// What is already written: played again after a jump, or the part two
		// qualities share when they are cut at different times.
		const fresh = blocks.filter(({ ms }) => ms > this.lastMs);
		if (!fresh.length) return [];
		if (start - Math.max(0, this.lastMs) > MAX_GAP_MS) {
			throw new Error(`audio is missing between ${this.lastMs} and ${start} ms`);
		}
		this.lastMs = Math.max(...fresh.map(({ ms }) => ms));
		const cluster = fresh.length === blocks.length ? bytes : buildCluster(fresh);
		if (this.started) return [cluster];
		if (this.header.length < 4) throw new Error("audio came before its header");
		this.started = true;
		return [...this.header, cluster];
	}
}
