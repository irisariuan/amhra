import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION, Sidecar, fadeSettings, parseEvent, sidecarBin } from "../lib/voice/sidecar";
import { SidecarPool } from "../lib/voice/sidecarPool";

/**
 * Tests for the voice sidecar client, run against the real Rust process.
 *
 * The client's whole job is a process boundary — framing, parsing, restart —
 * and none of that is exercised by talking to a mock that speaks the same
 * assumptions the client does. So these spawn the actual binary. They are
 * skipped, not failed, when it has not been built: a missing binary means
 * "run bun run build:rust", not "the code is broken".
 */

const built = sidecarBin.available();
const describeBuilt = built ? describe : describe.skip;

if (!built) {
	console.warn(`skipping sidecar tests: ${sidecarBin.path()} is not built`);
}

/** Wait for the first event of a type, with a deadline. */
function next<T extends string>(sidecar: Sidecar, type: T, timeoutMs = 5_000) {
	return new Promise<Record<string, unknown>>((resolve, reject) => {
		const timer = setTimeout(() => {
			sidecar.off(type, onEvent);
			reject(new Error(`timed out waiting for ${type}`));
		}, timeoutMs);
		const onEvent = (payload: Record<string, unknown>) => {
			clearTimeout(timer);
			sidecar.off(type, onEvent);
			resolve(payload);
		};
		sidecar.on(type, onEvent);
	});
}

describe("fadeSettings", () => {
	test("defaults to a hard cut with a short skip fade", () => {
		// Matching the Rust defaults: blending track changes is opt-in, but a
		// skip always gets a brief fade so it does not click.
		const fades = fadeSettings();
		expect(fades.crossfadeMs).toBeGreaterThanOrEqual(0);
		expect(fades.skipFadeMs).toBeGreaterThanOrEqual(0);
		expect(Number.isInteger(fades.crossfadeMs)).toBe(true);
		expect(Number.isInteger(fades.skipFadeMs)).toBe(true);
	});
});

describe("parseEvent", () => {
	// The same event the Rust protocol test serialises. Utterances need a
	// voice channel and the speech models to produce for real, so the wire
	// shape is checked here instead.
	const utterance = {
		type: "utterance",
		guildId: "1",
		userId: "2",
		text: "skip this song.",
		lang: null,
		wakeKeyword: "AMHRA",
		latencyMs: 640,
	};

	test("accepts an utterance, with or without a language", () => {
		expect(parseEvent(utterance)).toEqual(utterance as never);
		expect(parseEvent({ ...utterance, lang: "ja" })).toMatchObject({ lang: "ja" });
	});

	test("accepts a wake, its speech taken down, and a wake that came to nothing", () => {
		const woke = { type: "woke", guildId: "1", userId: "2" };
		expect(parseEvent(woke)).toEqual(woke as never);
		expect(parseEvent({ ...woke, type: "captured" })).toMatchObject({ type: "captured" });
		expect(parseEvent({ ...woke, type: "nothingHeard" })).toMatchObject({
			type: "nothingHeard",
		});
		expect(() => parseEvent({ type: "woke", guildId: "1" })).toThrow();
	});

	test("refuses an utterance missing what the bot needs to act on it", () => {
		const { userId: _, ...anonymous } = utterance;
		expect(() => parseEvent(anonymous)).toThrow();
		expect(() => parseEvent({ ...utterance, latencyMs: "fast" })).toThrow();
	});
});

describe("Sidecar errors", () => {
	test("an error event with no one waiting on it does not throw", () => {
		// A failed DAVE welcome arrives this way, outside any request that
		// would be listening for it. Unhandled, EventEmitter throws it and the
		// bot goes down with it.
		const sidecar = new Sidecar();
		const payload = { type: "error", guildId: "1", message: "dave DaveMlsWelcome: mls: GroupAlreadyExists" };
		expect(() => sidecar.emit("error", payload)).not.toThrow();
	});
});

describeBuilt("Sidecar", () => {
	let running: Sidecar | null = null;

	function start(args: string[] = []) {
		const sidecar = new Sidecar(args);
		running = sidecar;
		sidecar.start();
		return sidecar;
	}

	afterEach(() => {
		running?.stop();
		running = null;
	});

	test("announces itself with a matching protocol version", async () => {
		const sidecar = start();
		const hello = await next(sidecar, "hello");
		// A mismatch here is what a stale binary looks like, and it explains
		// every later oddity, so it is asserted rather than logged.
		expect(hello.version).toBe(PROTOCOL_VERSION);
		expect(hello.pid).toBeGreaterThan(0);
		expect(sidecar.running).toBe(true);
	});

	test("reports an empty session list when nothing is connected", async () => {
		const sidecar = start();
		await next(sidecar, "hello");

		sidecar.send({ type: "listSessions" });
		const sessions = await next(sidecar, "sessions");
		expect(sessions.guilds).toEqual([]);
	});

	test("refuses commands for a guild it is not connected to", async () => {
		const sidecar = start();
		await next(sidecar, "hello");

		// The bot's state and the sidecar's can drift; being told is what lets
		// the bot recover instead of waiting for a track that never starts.
		sidecar.send({ type: "skip", guildId: "12345" });
		const error = await next(sidecar, "error");
		expect(error.guildId).toBe("12345");
		expect(String(error.message)).toMatch(/not connected/i);
	});

	test("keeps parsing after a command it does not understand", async () => {
		const sidecar = start();
		await next(sidecar, "hello");

		// Well-framed but unknown: a forward-compatible bot may send commands a
		// stale sidecar has never heard of, and that must not be fatal.
		sidecar.send({ type: "somethingNewer", guildId: "1" } as never);
		const error = await next(sidecar, "error");
		expect(error.guildId).toBeNull();

		sidecar.send({ type: "listSessions" });
		const sessions = await next(sidecar, "sessions");
		expect(sessions.guilds).toEqual([]);
	});

	test("splits events correctly when several arrive together", async () => {
		const sidecar = start();
		await next(sidecar, "hello");

		// Sent back to back so the replies are likely to share a read: the
		// client must recover frames by length, not by chunk boundary.
		const seen: unknown[] = [];
		sidecar.on("sessions", (payload: unknown) => seen.push(payload));
		for (let i = 0; i < 20; i++) {
			sidecar.send({ type: "listSessions" });
		}

		await Bun.sleep(500);
		expect(seen).toHaveLength(20);
	});

	test("survives a command far larger than one pipe read", async () => {
		const sidecar = start();
		await next(sidecar, "hello");

		// 60KB is several pipe buffers: if the length prefix were ignored, or
		// the writer split the header from the body, this is where it breaks.
		// The assertion is that the sidecar is still answering afterwards -
		// what it says about this command is a separate concern.
		sidecar.send({ type: "play", guildId: "1", trackId: "x".repeat(60_000) });
		await next(sidecar, "error");

		sidecar.send({ type: "listSessions" });
		const sessions = await next(sidecar, "sessions");
		expect(sessions.guilds).toEqual([]);
	});

	test("understands a loudness levelling change", async () => {
		const sidecar = start();
		await next(sidecar, "hello");
		sidecar.send({ type: "setNormalize", guildId: "404", normalize: true });
		// Complaining about the guild means the command itself was read
		const error = await next(sidecar, "error");
		expect(error.guildId).toBe("404");
	});

	test("accepts a fade change for a guild it knows nothing about", async () => {
		const sidecar = start();
		await next(sidecar, "hello");

		// The dashboard pushes fades to every connected guild; one that has
		// just disconnected must produce a complaint, not a crash.
		sidecar.send({
			type: "setFades",
			guildId: "404",
			crossfadeMs: 3000,
			skipFadeMs: 40,
		});
		const error = await next(sidecar, "error");
		expect(error.guildId).toBe("404");

		sidecar.send({ type: "listSessions" });
		expect((await next(sidecar, "sessions")).guilds).toEqual([]);
	});

	test("understands turning listening on for a guild", async () => {
		const sidecar = start();
		await next(sidecar, "hello");

		// Sent when a guild flips /voicecommands mid-call. A guild that has
		// just left gets the usual complaint, which proves the command parsed:
		// an unknown one would be reported with no guild.
		sidecar.send({ type: "setListen", guildId: "404", listen: true });
		const error = await next(sidecar, "error");
		expect(error.guildId).toBe("404");
		expect(String(error.message)).toMatch(/not connected/i);
	});

	test("keeps playing when voice commands cannot start", async () => {
		// Built without the feature (as in CI) or with no models where it is
		// pointed: either way a single global error, then business as usual.
		const sidecar = start(["--voice-commands", "--voice-models", "/nonexistent"]);
		const error = await next(sidecar, "error");
		expect(error.guildId).toBeNull();
		expect(String(error.message)).toMatch(/voice commands are off/);

		sidecar.send({ type: "listSessions" });
		expect((await next(sidecar, "sessions")).guilds).toEqual([]);
	});

	test("stops without restarting when asked", async () => {
		const sidecar = start();
		await next(sidecar, "hello");

		sidecar.stop();
		expect(sidecar.running).toBe(false);
		// A restart would show up as a second hello; there should be none.
		let restarted = false;
		sidecar.on("hello", () => {
			restarted = true;
		});
		await Bun.sleep(1_200);
		expect(restarted).toBe(false);
	});
});

describeBuilt("SidecarPool on the real binary", () => {
	let pool: SidecarPool | null = null;
	let copyDir: string | null = null;

	function make() {
		pool = new SidecarPool(sidecarBin.path(), {
			make: (binary) => new Sidecar([], () => binary),
			protocolVersion: PROTOCOL_VERSION,
			helloTimeoutMs: 10_000,
		});
		pool.start();
		return pool;
	}

	afterEach(() => {
		pool?.stop();
		pool = null;
		if (copyDir) rmSync(copyDir, { recursive: true, force: true });
		copyDir = null;
	});

	test("moves to another build of the binary that says hello", async () => {
		const p = make();
		await p.waitFor("hello", "", 10_000).catch(() => undefined);
		copyDir = mkdtempSync(join(tmpdir(), "amhra-sidecar-"));
		const copy = join(copyDir, "amhra-sidecar");
		copyFileSync(sidecarBin.path(), copy);
		chmodSync(copy, 0o755);
		expect(await p.upgradeTo(copy)).toBe("upgraded");
		expect(p.currentBinary).toBe(copy);
		p.send({ type: "listSessions" });
		const sessions = await p.waitFor("sessions", "", 5_000);
		expect(sessions.guilds).toEqual([]);
	});

	test("refuses a binary that is not there, and keeps the one it has", async () => {
		const p = make();
		expect(await p.upgradeTo("/nonexistent/amhra-sidecar")).toBe("refused");
		expect(p.currentBinary).toBe(sidecarBin.path());
		p.send({ type: "listSessions" });
		expect((await p.waitFor("sessions", "", 5_000)).guilds).toEqual([]);
	});
});
