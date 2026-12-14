import { describe, expect, test } from "bun:test";
import { ReplyStream } from "../lib/mention/replyStream";

/**
 * A chat answer shown while the model writes it: sent once, edited no more
 * often than allowed, and finished or taken away at the end.
 */

type Sent = { id: number };

function recorder(fail: { send?: boolean; edit?: boolean } = {}) {
	const calls: string[] = [];
	let next = 0;
	return {
		calls,
		io: {
			send: async (content: string): Promise<Sent> => {
				if (fail.send) throw new Error("no");
				calls.push(`send ${content}`);
				return { id: next++ };
			},
			edit: async (_m: Sent, content: string) => {
				if (fail.edit) throw new Error("no");
				calls.push(`edit ${content}`);
			},
			remove: async () => {
				calls.push("remove");
			},
		},
	};
}

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a streamed reply", () => {
	test("is sent at once, then edited at most once a while, to the latest", async () => {
		const { calls, io } = recorder();
		const stream = new ReplyStream(io, 40);
		stream.update("a");
		await tick(5);
		stream.update("ab");
		stream.update("abc");
		expect(calls).toEqual(["send a"]);
		await tick(60);
		expect(calls).toEqual(["send a", "edit abc"]);
		expect(await stream.finish("abcd")).toEqual({ id: 0 });
		expect(calls).toEqual(["send a", "edit abc", "edit abcd"]);
	});

	test("finishing with what it already says changes nothing", async () => {
		const { calls, io } = recorder();
		const stream = new ReplyStream(io, 40);
		stream.update("done");
		await tick(5);
		expect(await stream.finish("done")).toEqual({ id: 0 });
		expect(calls).toEqual(["send done"]);
	});

	test("finishing before anything was sent sends nothing", async () => {
		const { calls, io } = recorder();
		const stream = new ReplyStream(io, 40);
		expect(await stream.finish("all")).toBeNull();
		stream.update("late");
		await tick(5);
		expect(calls).toEqual([]);
	});

	test("cancelling takes the message away, and only once", async () => {
		const { calls, io } = recorder();
		const stream = new ReplyStream(io, 40);
		stream.update("a");
		await tick(5);
		stream.update("ab");
		await stream.cancel();
		await stream.cancel();
		expect(await stream.finish("x")).toBeNull();
		await tick(60);
		expect(calls).toEqual(["send a", "remove"]);
	});

	test("cancelled while still being sent, it is taken away once sent", async () => {
		const { calls, io } = recorder();
		const stream = new ReplyStream(io, 40);
		stream.update("a");
		await tick(0);
		await stream.cancel();
		expect(calls).toEqual(["send a", "remove"]);
	});

	test("a failed send leaves the answer to the caller", async () => {
		const { calls, io } = recorder({ send: true });
		const stream = new ReplyStream(io, 40);
		stream.update("a");
		await tick(5);
		expect(await stream.finish("all")).toBeNull();
		expect(calls).toEqual([]);
	});

	test("a failed edit stops the stream, and the message is taken away", async () => {
		const { calls, io } = recorder({ edit: true });
		const stream = new ReplyStream(io, 10);
		stream.update("a");
		await tick(5);
		stream.update("ab");
		await tick(20);
		stream.update("abc");
		await tick(20);
		expect(await stream.finish("all")).toBeNull();
		expect(calls).toEqual(["send a", "remove"]);
	});
});
