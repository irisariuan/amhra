import { describe, expect, test } from "bun:test";
import { Language } from "../lib/interaction";
import { languageVariants } from "../lib/language";
import {
	type Clock,
	type EditableMessage,
	ROTATE_FOR_MS,
	ROTATE_MS,
	type TranscriptStage,
	TranscriptStatus,
} from "../lib/voice/transcriptStatus";

/** A clock moved by hand, running whatever is due as it goes. */
function fakeClock() {
	let now = 0;
	let timers: { run: () => void; ms: number; next: number }[] = [];
	const clock: Clock = {
		now: () => now,
		every(run, ms) {
			const timer = { run, ms, next: now + ms };
			timers.push(timer);
			return () => {
				timers = timers.filter((other) => other !== timer);
			};
		},
	};
	const advance = (ms: number) => {
		const until = now + ms;
		for (;;) {
			const due = timers.filter((timer) => timer.next <= until).sort((a, b) => a.next - b.next)[0];
			if (!due) break;
			now = due.next;
			due.next += due.ms;
			due.run();
		}
		now = until;
	};
	return { clock, advance };
}

/** A message that records what it was edited to. */
function fakeMessage() {
	const contents: string[] = [];
	const message: EditableMessage = {
		edit: async ({ content }) => {
			contents.push(content);
		},
	};
	return { message, contents };
}

const WORDINGS: Record<TranscriptStage, string[]> = {
	listening: ["listening", "all ears", "still listening"],
	transcribing: ["transcribing", "writing it down"],
	generating: ["model generating", "thinking"],
};

/** Let queued edits run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("TranscriptStatus", () => {
	test("rotates a stage's wordings while it lasts", async () => {
		const { clock, advance } = fakeClock();
		const { message, contents } = fakeMessage();
		new TranscriptStatus(Promise.resolve(message), "listening", (stage) => WORDINGS[stage], clock);
		advance(ROTATE_MS * 3);
		await settle();
		// The first wording was posted with the message, so rotation starts
		// at the second and comes back round.
		expect(contents).toEqual(["all ears", "still listening", "listening"]);
	});

	test("a new stage shows its first wording at once, then rotates on its own time", async () => {
		const { clock, advance } = fakeClock();
		const { message, contents } = fakeMessage();
		const status = new TranscriptStatus(Promise.resolve(message), "listening", (stage) => WORDINGS[stage], clock);
		advance(ROTATE_MS - 1);
		status.set("transcribing");
		advance(ROTATE_MS - 1);
		await settle();
		expect(contents).toEqual(["transcribing"]);
		advance(1);
		status.set("transcribing");
		status.set("generating");
		await settle();
		expect(contents).toEqual(["transcribing", "writing it down", "model generating"]);
	});

	test("what they have said goes under the wording, the latest only, and stops the rotation", async () => {
		const { clock, advance } = fakeClock();
		const contents: string[] = [];
		let release = () => {};
		const message: EditableMessage = {
			edit: ({ content }) =>
				new Promise<void>((resolve) => {
					contents.push(content);
					release = resolve;
				}),
		};
		const status = new TranscriptStatus(Promise.resolve(message), "listening", (stage) => WORDINGS[stage], clock);
		status.heard("play");
		await settle();
		expect(contents).toEqual(["listening\nplay"]);
		// Two more behind the slow edit: the first never shows.
		status.heard("play bad");
		status.heard("play bad guy");
		release();
		await settle();
		expect(contents).toEqual(["listening\nplay", "listening\nplay bad guy"]);
		release();
		advance(ROTATE_MS - 1);
		status.heard("play bad guy now");
		advance(ROTATE_MS - 1);
		await settle();
		expect(contents.at(-1)).toBe("listening\nplay bad guy now");
		release();
		// Moving on keeps the words.
		status.set("transcribing");
		await settle();
		expect(contents.at(-1)).toBe("transcribing\nplay bad guy now");
	});

	test("nothing lands after finish, even an edit queued behind a slow one", async () => {
		const { clock, advance } = fakeClock();
		const contents: string[] = [];
		let release = () => {};
		const message: EditableMessage = {
			edit: ({ content }) =>
				new Promise<void>((resolve) => {
					contents.push(content);
					release = resolve;
				}),
		};
		const status = new TranscriptStatus(Promise.resolve(message), "listening", (stage) => WORDINGS[stage], clock);
		status.set("transcribing");
		status.set("generating");
		await settle();
		// "transcribing" is in flight; "model generating" waits behind it.
		const finished = status.finish();
		release();
		expect(await finished).toBe(message);
		advance(ROTATE_MS * 4);
		await settle();
		expect(contents).toEqual(["transcribing"]);
	});

	test("stops rotating after a while, for a wake that is never answered", async () => {
		const { clock, advance } = fakeClock();
		const { message, contents } = fakeMessage();
		new TranscriptStatus(Promise.resolve(message), "listening", (stage) => WORDINGS[stage], clock);
		advance(ROTATE_FOR_MS);
		await settle();
		const edits = contents.length;
		advance(ROTATE_FOR_MS);
		await settle();
		expect(contents.length).toBe(edits);
	});

	test("settles, without the loading emoji, when it stops rotating or is dropped", async () => {
		const wordings = (stage: TranscriptStage, settled?: boolean) =>
			WORDINGS[stage].map((wording) => (settled ? wording : `${wording} <a:loading1:1>`));
		const { clock, advance } = fakeClock();
		const timedOut = fakeMessage();
		new TranscriptStatus(Promise.resolve(timedOut.message), "listening", wordings, clock);
		advance(ROTATE_FOR_MS + ROTATE_MS);
		await settle();
		expect(timedOut.contents.at(-1)).not.toContain("loading1");

		const dropped = fakeMessage();
		const status = new TranscriptStatus(Promise.resolve(dropped.message), "generating", wordings, clock);
		status.heard("said");
		await status.settle();
		expect(dropped.contents.at(-1)).toBe("model generating\nsaid");
	});

	test("settling a line the timer already settled edits nothing more", async () => {
		const wordings = (stage: TranscriptStage, settled?: boolean) =>
			WORDINGS[stage].map((wording) => (settled ? wording : `${wording} <a:loading1:1>`));
		const { clock, advance } = fakeClock();
		const { message, contents } = fakeMessage();
		const status = new TranscriptStatus(Promise.resolve(message), "listening", wordings, clock);
		advance(ROTATE_FOR_MS + ROTATE_MS);
		await settle();
		const edits = contents.length;
		await status.settle();
		expect(contents.length).toBe(edits);
	});

	test("settling before the freeze's settled edit lands still settles the line", async () => {
		const wordings = (stage: TranscriptStage, settled?: boolean) =>
			WORDINGS[stage].map((wording) => (settled ? wording : `${wording} <a:loading1:1>`));
		const { clock, advance } = fakeClock();
		const contents: string[] = [];
		let slow = false;
		let release = () => {};
		const message: EditableMessage = {
			edit: ({ content }) => {
				contents.push(content);
				if (!slow) return Promise.resolve();
				return new Promise<void>((resolve) => {
					release = resolve;
				});
			},
		};
		const status = new TranscriptStatus(Promise.resolve(message), "listening", wordings, clock);
		advance(ROTATE_FOR_MS - ROTATE_MS);
		await settle();
		// The freeze queues its settled edit, and settle() comes before its turn,
		// so that edit never lands
		slow = true;
		advance(ROTATE_MS);
		const settling = status.settle();
		slow = false;
		release();
		await settling;
		expect(contents.at(-1)).not.toContain("loading1");
	});

	test("once it stopped rotating, later words and stages show without the emoji", async () => {
		const wordings = (stage: TranscriptStage, settled?: boolean) =>
			WORDINGS[stage].map((wording) => (settled ? wording : `${wording} <a:loading1:1>`));
		const { clock, advance } = fakeClock();
		const { message, contents } = fakeMessage();
		const status = new TranscriptStatus(Promise.resolve(message), "listening", wordings, clock);
		advance(ROTATE_FOR_MS + ROTATE_MS);
		await settle();
		const edits = contents.length;
		status.heard("late words");
		await settle();
		status.set("generating");
		await settle();
		advance(ROTATE_MS * 3);
		await settle();
		expect(contents.length).toBeGreaterThan(edits);
		for (const content of contents.slice(edits)) expect(content).not.toContain("loading1");
	});

	test("once it stops rotating, it says no answer is coming, until something shows one still may", async () => {
		const { clock, advance } = fakeClock();
		const { message, contents } = fakeMessage();
		const status = new TranscriptStatus(
			Promise.resolve(message),
			"listening",
			(stage) => WORDINGS[stage],
			clock,
			"gave up",
		);
		status.heard("said");
		await settle();
		expect(contents.at(-1)).toBe("listening\nsaid");
		advance(ROTATE_FOR_MS + ROTATE_MS);
		await settle();
		expect(contents.at(-1)).toEndWith("\nsaid\ngave up");
		advance(ROTATE_MS * 3);
		await settle();
		expect(contents.at(-1)).toEndWith("\nsaid\ngave up");
		// Words still coming in: the wake is alive, so the gave-up line goes
		status.heard("more");
		await settle();
		expect(contents.at(-1)).toEndWith("\nmore");
		expect(contents.at(-1)).not.toContain("gave up");
	});

	test("a stage reached after it stopped rotating takes the gave-up line away", async () => {
		const { clock, advance } = fakeClock();
		const { message, contents } = fakeMessage();
		const status = new TranscriptStatus(
			Promise.resolve(message),
			"listening",
			(stage) => WORDINGS[stage],
			clock,
			"gave up",
		);
		advance(ROTATE_FOR_MS + ROTATE_MS);
		await settle();
		expect(contents.at(-1)).toEndWith("\ngave up");
		status.set("generating");
		await settle();
		expect(contents.at(-1)).toBe("model generating");
	});

	test("a status that could not be posted edits nothing", async () => {
		const { clock, advance } = fakeClock();
		const status = new TranscriptStatus<EditableMessage>(
			Promise.resolve(null),
			"listening",
			(stage) => WORDINGS[stage],
			clock,
		);
		status.set("generating");
		advance(ROTATE_MS * 2);
		expect(await status.finish()).toBeNull();
	});
});

describe("the status wordings", () => {
	const stages = ["listening", "transcribing", "generating"];

	test("every language has several for every stage, each naming the member", () => {
		for (const language of [Language.English, Language.Japanese, Language.Korean, Language.TraditionalChinese]) {
			for (const stage of stages) {
				const wordings = languageVariants(`voice_transcript_${stage}`, language, { user: "<@1>" });
				expect(wordings.length).toBeGreaterThanOrEqual(3);
				for (const wording of wordings) expect(wording).toContain("<@1>");
			}
		}
	});

	test("the first wording of each is the plain phrase", () => {
		const first = (stage: string) => languageVariants(`voice_transcript_${stage}`, Language.English, { user: "x" })[0];
		expect(first("listening")).toContain("listening…");
		expect(first("transcribing")).toContain("transcribing…");
		expect(first("generating")).toContain("model generating…");
	});
});
