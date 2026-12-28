import { describe, expect, test } from "bun:test";
import { SongAudio } from "../lib/voice/browserFetch";
import { WebmJoiner } from "../lib/voice/webmJoin";

const element = (id: string, body: Buffer) => {
	const size = Buffer.alloc(4);
	size.writeUInt32BE(0x10000000 | body.length);
	return Buffer.concat([Buffer.from(id, "hex"), size, body]);
};
const header = (mark = "a") =>
	Buffer.concat([
		element("1a45dfa3", Buffer.from("webm")),
		Buffer.from("1853806701ffffffffffffff", "hex"),
		element("1549a966", Buffer.from("info")),
		element("1654ae6b", Buffer.from(`tracks ${mark}`)),
		element("1c53bb6b", Buffer.from("cues")),
	]);
/** A cluster of 20 ms blocks from `start` to `end` */
const cluster = (start: number, end: number) => {
	const time = Buffer.alloc(4);
	time.writeUInt32BE(start);
	const blocks = [];
	for (let at = start; at < end; at += 20) {
		const block = Buffer.from([0x81, 0, 0, 0x80, 1, 2, 3]);
		block.writeInt16BE(at - start, 1);
		blocks.push(element("a3", block));
	}
	return element("1f43b675", Buffer.concat([element("e7", time), ...blocks]));
};
const join = (joiner: WebmJoiner, ...pieces: Buffer[]) =>
	Buffer.concat(pieces.flatMap((piece) => joiner.push(piece)));

const whole = join(new WebmJoiner(), header(), cluster(0, 1000), cluster(1000, 2000));

describe("joining the audio a player was fed", () => {
	test("pieces cut anywhere give the same file, without the cues", () => {
		const bytes = Buffer.concat([header(), cluster(0, 1000), cluster(1000, 2000)]);
		for (const size of [1, 7, 333, bytes.length]) {
			const pieces = [];
			for (let at = 0; at < bytes.length; at += size) pieces.push(bytes.subarray(at, at + size));
			const joiner = new WebmJoiner();
			expect(join(joiner, ...pieces).equals(whole)).toBe(true);
			expect(joiner.endMs).toBe(1980);
		}
		expect(whole.includes("cues")).toBe(false);
		expect(whole.includes("tracks a")).toBe(true);
	});

	test("a part played again is kept once", () => {
		const joined = join(new WebmJoiner(), header(), cluster(0, 1000), cluster(0, 1000), cluster(1000, 2000));
		expect(joined.equals(whole)).toBe(true);
	});

	test("a new header after a change of quality is left out", () => {
		const joined = join(new WebmJoiner(), header(), cluster(0, 1000), header("b"), cluster(1000, 2000));
		expect(joined.equals(whole)).toBe(true);
	});

	test("a piece the player gave up on is forgotten", () => {
		const joiner = new WebmJoiner();
		const start = join(joiner, header(), cluster(0, 1000), cluster(1000, 2000).subarray(0, 50));
		joiner.reset();
		expect(Buffer.concat([start, join(joiner, cluster(1000, 2000))]).equals(whole)).toBe(true);
	});

	test("missing audio is an error, not a silent cut", () => {
		const joiner = new WebmJoiner();
		join(joiner, header(), cluster(0, 1000));
		expect(() => joiner.push(cluster(2000, 3000))).toThrow("missing between 980 and 2000");
	});
});

describe("telling the song from the adverts", () => {
	const message = (id: number, seconds: number, bytes: Buffer) => `${id}|${seconds}|data|${bytes.toString("base64")}`;

	test("only the stream as long as the video is written", () => {
		const out: Buffer[] = [];
		const audio = new SongAudio((bytes) => out.push(bytes));
		audio.take(message(1, 15, Buffer.concat([header("ad"), cluster(0, 1000)])));
		audio.take(message(2, 200.4, Buffer.concat([header(), cluster(0, 1000)])));
		expect(out).toEqual([]);
		audio.seconds = 200;
		audio.flush();
		audio.take(message(1, 15, cluster(1000, 2000)));
		audio.take(message(2, 200.4, cluster(1000, 2000)));
		expect(Buffer.concat(out).equals(whole)).toBe(true);
		expect(audio.endMs).toBe(1980);
	});
});
