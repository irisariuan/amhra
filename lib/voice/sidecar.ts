import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { EventEmitter } from "node:events";
import type { Guild, VoiceBasedChannel } from "discord.js";
import { z } from "zod";
import { logger, relayProgramLine } from "../log/logger";
import { readSetting } from "../setting";
import { jsRuntimes } from "./jsRuntime";
import { cacheDir } from "./cache";
import { fadesFrom } from "./fades";
import { serverValue } from "../serverSetting";
import { nativeBinary } from "./nativeBinary";
import { proxyList } from "./proxyStore";
import { SidecarPool } from "./sidecarPool";
import {
	guildListens,
	voiceCommandArgs,
	voiceCommandsAllowed,
	voiceTimings,
} from "./voiceSetting";
import type {
	Command as WireCommand,
	Event as WireEvent,
} from "../../rust/amhra-sidecar/bindings/protocol";

const log = logger("voice");

/**
 * Client for the Rust voice sidecar.
 *
 * The bot keeps the main gateway, the queue, and every user-facing decision.
 * The sidecar owns the voice connection, the encryption and the 20ms tick —
 * the parts that must not wait on this event loop. Audio never crosses the
 * boundary: what travels is a handful of control messages per user action, so
 * a track playing costs this process nothing.
 *
 * Frames are length-prefixed JSON (4-byte big-endian length, then the body)
 * over the child's stdin and stdout. Logs come back on stderr and are never
 * framed, which is what keeps stdout parseable.
 */

/** Kept in step with PROTOCOL_VERSION in the Rust protocol module. */
export const PROTOCOL_VERSION = 5;
/** Restart backoff bounds after an unexpected exit. */
const MIN_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 30_000;
/**
 * How long to let a leave settle before rejoining. The gateway has to see the
 * old voice state go before it will treat the next op 4 as a new session.
 */
const VOICE_STATE_RESET_MS = 500;

const sessionState = z.object({
	guildId: z.string(),
	channelId: z.string(),
	paused: z.boolean(),
	gain: z.number(),
	queues: z.array(
		z.object({
			queueId: z.string(),
			trackId: z.string().nullable(),
			positionMs: z.number(),
			paused: z.boolean(),
			gain: z.number(),
			speed: z.number(),
		}),
	),
});

/**
 * Mirrors the Event enum in rust/amhra-sidecar/src/protocol.rs, whose generated
 * declarations live in that crate's bindings/protocol.d.ts. Parsed rather than
 * cast: this is a process boundary, and a version skew should be a clear error
 * rather than an undefined field three calls later.
 *
 * The declarations cannot replace this — a type checks nothing at runtime,
 * which is the whole job here — so `sameShape` below checks the two against
 * each other at compile time instead. Adding a variant on the Rust side and
 * forgetting this one is then a build failure rather than a parse error in
 * production.
 */
const event = z.discriminatedUnion("type", [
	z.object({ type: z.literal("hello"), version: z.number(), pid: z.number() }),
	z.object({ type: z.literal("ready"), guildId: z.string(), daveVersion: z.number() }),
	z.object({ type: z.literal("started"), guildId: z.string(), queueId: z.string(), trackId: z.string() }),
	z.object({ type: z.literal("finished"), guildId: z.string(), queueId: z.string(), trackId: z.string() }),
	z.object({ type: z.literal("starved"), guildId: z.string(), queueId: z.string(), trackId: z.string() }),
	z.object({
		type: z.literal("position"),
		guildId: z.string(),
		queueId: z.string(),
		trackId: z.string(),
		positionMs: z.number(),
		// Left out by a sidecar from before it told how much is fetched
		fetchedMs: z.number().nullable().default(null),
	}),
	z.object({ type: z.literal("idle"), guildId: z.string() }),
	z.object({ type: z.literal("reconnecting"), guildId: z.string(), reason: z.string() }),
	z.object({ type: z.literal("disconnected"), guildId: z.string(), reason: z.string() }),
	z.object({
		type: z.literal("error"),
		guildId: z.string().nullable(),
		message: z.string(),
	}),
	z.object({ type: z.literal("sessions"), guilds: z.array(sessionState) }),
	// Someone in a listening guild said the name; an utterance or a
	// nothingHeard from them follows.
	z.object({ type: z.literal("woke"), guildId: z.string(), userId: z.string() }),
	// What they said after it has ended and is being transcribed.
	z.object({ type: z.literal("captured"), guildId: z.string(), userId: z.string() }),
	z.object({ type: z.literal("nothingHeard"), guildId: z.string(), userId: z.string() }),
	// What they have said so far, for someone who asked to see their words.
	z.object({ type: z.literal("partial"), guildId: z.string(), userId: z.string(), text: z.string() }),
	// Their last command heard again, when the model asked.
	z.object({
		type: z.literal("retranscribed"),
		guildId: z.string(),
		userId: z.string(),
		text: z.string().nullable(),
		lang: z.string().nullable(),
	}),
	// Only from a sidecar started with --voice-commands, and only for guilds
	// that opted in. What was heard after the wake word, as text; turned into a
	// command by lib/voice/voiceCommands.ts.
	z.object({
		type: z.literal("utterance"),
		guildId: z.string(),
		userId: z.string(),
		text: z.string(),
		lang: z.string().nullable(),
		wakeKeyword: z.string(),
		latencyMs: z.number(),
	}),
]);

/**
 * Check one decoded frame against the protocol. Throws on anything the Rust
 * side would not have sent.
 */
export function parseEvent(payload: unknown): SidecarEvent {
	return event.parse(payload);
}

export type SidecarEvent = z.infer<typeof event>;
export type SidecarSession = z.infer<typeof sessionState>;

/**
 * The commands, taken from the Rust definition rather than restated here.
 * Nothing about them needs checking at runtime — this side is the one writing
 * them — so the generated declaration is the whole story.
 */
export type SidecarCommand = WireCommand;

/** True only when the two types are each other, not merely assignable. */
type SameShape<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/**
 * Fails to compile when the schema above and the Rust enum have drifted.
 * Regenerate the declarations with `cargo test --manifest-path rust/Cargo.toml`.
 */
const sameShape: SameShape<SidecarEvent, WireEvent> = true;
void sameShape;

export const sidecarBin = nativeBinary(
	(setting) => setting.NATIVE_VOICE_BIN,
	"amhra-sidecar",
);

/**
 * A running sidecar process, restarted if it dies.
 *
 * Emits every {@link SidecarEvent} by its `type`, and `"event"` for anything
 * that wants the whole stream.
 */
export class Sidecar extends EventEmitter {
	private child: ChildProcessWithoutNullStreams | null = null;
	private pending = Buffer.alloc(0);
	private backoff = MIN_BACKOFF_MS;
	private stopping = false;
	/** It exited, or could not be run, and has not come up since. */
	failing = false;
	/** Guilds the sidecar holds or was told to connect to, so losing them can be reported. */
	readonly guilds = new Set<string>();

	/**
	 * `extraArgs` are passed to the binary after the cache directory; as a
	 * function, they are asked for again each time it starts, so a restart
	 * after a crash starts from the settings as they are then.
	 */
	constructor(
		private readonly extraArgs: string[] | (() => string[]) = [],
		/** Which build to run; the pool hands each process its own. */
		private readonly binary: () => string = () => sidecarBin.path(),
	) {
		super();
		// An "error" emitted with nobody listening is thrown by EventEmitter,
		// so one failed DAVE welcome would take the whole bot down. `track` has
		// already logged it; listeners that care subscribe on their own.
		this.on("error", () => {});
	}

	start() {
		if (this.child) return;
		this.stopping = false;

		const binary = this.binary();
		log.debug(`Starting the voice sidecar: ${binary}`);
		const extra = typeof this.extraArgs === "function" ? this.extraArgs() : this.extraArgs;
		const args = ["--cache-dir", cacheDir(), ...extra];
		// Streaming with caching off, the sidecar walks the same client ladder
		// the fetcher does, so it is handed the same operator override.
		const clients = `${process.cwd()}/data/youtube-clients.json`;
		if (existsSync(clients)) args.push("--profiles", clients);
		let child: ChildProcessWithoutNullStreams;
		try {
			child = spawn(binary, args, {
				stdio: ["pipe", "pipe", "pipe"],
				env: { ...process.env, YTDLP_JS_RUNTIMES: jsRuntimes().join("\n") },
			});
		} catch (error) {
			// Thrown at once for a file that is no program for this machine
			log.error(`Voice sidecar failed to run: ${binary}`, { error });
			this.failing = true;
			setImmediate(() => this.closed(null));
			return;
		}
		this.child = child;

		// A write after the sidecar died (EPIPE) is logged, not thrown
		child.stdin.on("error", (error) => log.warn("Could not write to the voice sidecar", { error }));
		child.stdout.on("data", (chunk: Buffer) => this.consume(chunk));
		child.stderr.on("data", (chunk: Buffer) => {
			for (const line of chunk.toString().split("\n")) {
				if (line.trim()) relayProgramLine(log, line);
			}
		});
		child.on("error", (error) => {
			log.error(`Voice sidecar failed to run: ${binary}`, { error });
		});
		child.on("close", (code) => this.closed(code));
	}

	/** It is gone, or never ran: say so, and try again in a while. */
	private closed(code: number | null) {
		this.child = null;
		this.pending = Buffer.alloc(0);
		// Every guild it was holding is gone with it.
		for (const guildId of this.guilds) {
			const payload: SidecarEvent = {
				type: "disconnected",
				guildId,
				reason: `sidecar exited (${code})`,
			};
			this.emit("disconnected", payload);
			this.emit("event", payload);
		}
		this.guilds.clear();
		if (!this.stopping) this.failing = true;
		this.emit("exited", code);
		if (this.stopping) return;

		log.warn(`Voice sidecar exited (${code}), restarting in ${this.backoff}ms`);
		// Checked again when it fires: a stop asked for during the wait
		// must not be undone by the restart.
		setTimeout(() => {
			if (!this.stopping) this.start();
		}, this.backoff);
		this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
	}

	/** Stop without restarting. */
	stop() {
		this.stopping = true;
		if (!this.child) return;
		this.send({ type: "shutdown" });
		// The sidecar also exits when its stdin closes, so this is belt and
		// braces rather than the only route out.
		this.child.stdin.end();
		// A hung process ignores both, so it is killed if still there.
		const child = this.child;
		setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}, 5_000).unref();
		this.child = null;
		this.guilds.clear();
	}

	get running() {
		return this.child !== null;
	}

	send(command: SidecarCommand) {
		const child = this.child;
		if (!child) {
			log.warn(`Voice sidecar is not running; dropped ${command.type}`);
			return false;
		}
		const payload = Buffer.from(JSON.stringify(command), "utf8");
		const header = Buffer.alloc(4);
		header.writeUInt32BE(payload.length, 0);
		// Before it answers: a crash while it connects loses the guild too.
		if (command.type === "connect") this.guilds.add(command.guildId);
		// One write, so a crash cannot leave a header without its body.
		child.stdin.write(Buffer.concat([header, payload]));
		return true;
	}

	/** Wait for the next event of a given type for a guild. */
	waitFor<T extends SidecarEvent["type"]>(
		type: T,
		guildId: string,
		timeoutMs = 15_000,
	): Promise<Extract<SidecarEvent, { type: T }>> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.off(type, onEvent);
				reject(new Error(`timed out waiting for ${type} in ${guildId}`));
			}, timeoutMs);

			const onEvent = (payload: SidecarEvent) => {
				if ("guildId" in payload && payload.guildId !== guildId) return;
				clearTimeout(timer);
				this.off(type, onEvent);
				resolve(payload as Extract<SidecarEvent, { type: T }>);
			};
			this.on(type, onEvent);
		});
	}

	/** Split the byte stream back into frames. */
	private consume(chunk: Buffer) {
		this.pending = Buffer.concat([this.pending, chunk]);

		for (;;) {
			if (this.pending.length < 4) return;
			const length = this.pending.readUInt32BE(0);
			if (this.pending.length < 4 + length) return;

			const body = this.pending.subarray(4, 4 + length);
			this.pending = this.pending.subarray(4 + length);

			let parsed: SidecarEvent;
			try {
				parsed = parseEvent(JSON.parse(body.toString("utf8")));
			} catch (error) {
				// An unparseable event means the two sides disagree about the
				// protocol, which is worth saying loudly and exactly once per
				// frame rather than crashing the bot.
				log.error(`Unrecognised sidecar event: ${body.toString("utf8").slice(0, 200)}`, { error });
				continue;
			}

			this.track(parsed);
			this.emit(parsed.type, parsed);
			this.emit("event", parsed);
		}
	}

	private track(payload: SidecarEvent) {
		switch (payload.type) {
			case "hello":
				// A version mismatch is not fatal on its own, but it explains
				// every strange thing that follows.
				if (payload.version !== PROTOCOL_VERSION) {
					log.warn(`Voice sidecar speaks protocol ${payload.version}, this bot speaks ${PROTOCOL_VERSION}`);
				}
				this.backoff = MIN_BACKOFF_MS;
				this.failing = false;
				log.info(`Voice sidecar ready (pid ${payload.pid})`);
				break;
			case "ready":
				this.guilds.add(payload.guildId);
				break;
			case "disconnected":
				this.guilds.delete(payload.guildId);
				break;
			case "error":
				log.error(`Voice sidecar error: ${payload.message}`, { guild: payload.guildId });
				break;
			default:
				break;
		}
	}
}

/**
 * The fade lengths a fresh guild starts with: the server's own, else the ones
 * for every server, else the global config's (lib/serverSetting.ts).
 *
 * A guild can then be adjusted away from this from the dashboard's player
 * controls; this is only the default it begins at.
 */
export function fadeSettings(guildId: string) {
	return fadesFrom({
		CROSSFADE_IN_MS: serverValue(guildId, "crossfadeMs"),
		SKIP_FADE_IN_MS: serverValue(guildId, "skipFadeMs"),
	});
}

/** Whether a guild's songs are all played at about the same loudness. */
export function normalizesVolume(guildId: string) {
	return serverValue(guildId, "normalizeVolume") === true;
}

let shared: SidecarPool | null = null;

/**
 * The process-wide sidecar, started on first use. With voice commands allowed
 * it loads their models, so changing that setting needs a restart.
 *
 * It is a pool (sidecarPool.ts) so a new build of the binary can take over
 * one server at a time; with no upgrade under way it is one process. It starts
 * on the build the deploy loop last switched to, when that build still fits
 * the code running here (lib/nativeUpgrade.ts).
 */
export function sidecar(): SidecarPool {
	if (!shared) {
		shared = new SidecarPool(sidecarBin.path(), {
			make: (binary) => new Sidecar(() => voiceCommandArgs(), () => binary),
			protocolVersion: PROTOCOL_VERSION,
			log: (message) => log.info(message),
		});
		shared.on("hello", syncProxies);
		shared.start();
	}
	return shared;
}

/** The pool if it was started, without starting it. */
export function runningSidecar(): SidecarPool | null {
	return shared;
}

/**
 * Hand the voice command timings in the settings to the running sidecar, so a
 * change applies without a restart. Does nothing when it is not running, or
 * not listening for voice commands: it starts with them as they are.
 */
export function syncVoiceTimings(setting = readSetting()) {
	if (!voiceCommandsAllowed(setting)) return;
	const command: SidecarCommand = { type: "setTimings", ...voiceTimings(setting) };
	alsoSettings?.(command);
	if (shared?.running) shared.send(command);
}

/** Where else a setting for the sidecar goes: the helpers' sidecars. */
let alsoSettings: ((command: SidecarCommand) => void) | null = null;

/**
 * Send the settings that {@link syncVoiceTimings} and
 * {@link sendWakeClipUsers} hand the sidecar to `send` as well. The helpers'
 * sidecars are the same build as the bot, so no older protocol needs minding.
 */
export function alsoSendSettingsTo(send: (command: SidecarCommand) => void) {
	alsoSettings = send;
}

/**
 * Tell the running sidecar whose wake clips to keep. Does nothing when it is
 * not running: it is told again on its `hello`.
 */
export function sendWakeClipUsers(userIds: string[], allExcept: boolean) {
	alsoSettings?.({ type: "setWakeClipUsers", userIds, allExcept });
	if (!shared?.running) return;
	// A sidecar older than protocol 3 ignores allExcept and would keep the
	// clips of exactly those named, so it is told to keep nobody's.
	if (allExcept && shared.oldestProtocol < 3) shared.send({ type: "setWakeClipUsers", userIds: [], allExcept: false });
	else shared.send({ type: "setWakeClipUsers", userIds, allExcept });
}

/**
 * Tell the running sidecar whose voice it may hear: the Amhra users who did
 * not turn voice commands off (lib/agreement.ts). It drops everyone else's
 * audio before the spotter, so nobody else is listened to or has clips kept.
 * Does nothing when it is not running: it is told again on its `hello`. It is
 * sent whatever the oldest protocol, so a new sidecar hears of agreements
 * while an old one drains: a sidecar older than protocol 4 does not know the
 * command, reports a bad frame and keeps reading. The bot drops what such a
 * sidecar hears from anyone else, and keeps nobody else's clips, itself.
 */
export function sendVoiceUsers(userIds: string[]) {
	alsoSettings?.({ type: "setVoiceUsers", userIds });
	if (!shared?.running) return;
	shared.send({ type: "setVoiceUsers", userIds });
}

/**
 * Hand the running sidecar the proxies its streams go through (proxyStore.ts),
 * so a change applies without a restart. One older than protocol 5 does not
 * know the command, reports a bad frame and keeps the list it started with.
 */
export function syncProxies() {
	if (shared?.running) shared.send({ type: "setProxies", proxies: proxyList() });
}

export function stopSidecar() {
	shared?.stop();
	shared = null;
}

/**
 * Join a voice channel and hand the connection to the sidecar.
 *
 * discord.js already knows how to do the gateway half of this: its
 * `voiceAdapterCreator` sends the op 4 voice state update and reports the two
 * events that answer it. Reusing it means the sidecar never needs a gateway
 * connection of its own, and the bot's existing shard handles everything.
 *
 * The same holds for leaving. The sidecar can close its voice socket, but the
 * bot's seat in the channel belongs to the gateway, and only an op 4 with no
 * channel gives it up — so `leave` is returned beside the handshake for
 * whoever ends the session to call.
 */
export function joinVoiceViaSidecar(
	channel: VoiceBasedChannel,
	deaf = true,
	onLibraryDestroy?: () => void,
	hooks: JoinHooks = {},
) {
	const guild: Guild = channel.guild;
	const client = guild.client;
	const userId = client.user?.id;
	if (!userId) throw new Error("The client is not logged in yet");

	let leaveGateway = () => {};
	const connected = new Promise<void>((resolve, reject) => {
		let sessionId: string | undefined;
		let endpoint: string | undefined;
		let token: string | undefined;
		/**
		 * Updates that arrive before the join payload describe the session being
		 * torn down, whose token is already spent. Taking them would hand the
		 * sidecar credentials that are dead on arrival.
		 */
		let joining = false;
		let settled = false;
		/** Set while the old voice state is being stood down before joining. */
		let leaving = false;
		let leaveTimer: ReturnType<typeof setTimeout> | undefined;

		/** The channel the gateway last put the bot in. */
		let channelId = channel.id;

		const adapter = guild.voiceAdapterCreator({
			onVoiceStateUpdate: (state) => {
				if (state.user_id !== userId) return;
				if (settled && joining) {
					// After the handshake, a state update means someone else
					// moved the bot: a moderator dragged it to another channel,
					// or disconnected it outright.
					if (!state.channel_id) {
						hooks.onRemoved?.();
						return;
					}
					sessionId = state.session_id ?? sessionId;
					if (state.channel_id !== channelId) {
						channelId = state.channel_id;
						hooks.onMoved?.(channelId);
					}
					return;
				}
				if (!joining) {
					// The leave landed. Waiting for this rather than for a fixed
					// delay is what makes the rejoin reliable: the gateway only
					// mints a token for a session it considers new, and how long
					// it takes to forget the old one is not ours to guess.
					if (leaving && !state.channel_id) {
						leaving = false;
						clearTimeout(leaveTimer);
						join();
					}
					return;
				}
				sessionId = state.session_id ?? undefined;
				ready();
			},
			onVoiceServerUpdate: (server) => {
				if (!joining) return;
				endpoint = server.endpoint ?? undefined;
				token = server.token;
				if (settled) {
					// A new token after the handshake: the bot was moved, or
					// its voice server changed. The old voice socket is closed
					// (a move ends it with 4014), so the sidecar is handed the
					// new credentials. It keeps the guild's queues and swaps
					// only the connection, and the music carries on.
					if (endpoint && sessionId) connect();
					return;
				}
				ready();
			},
			destroy: () => {
				// The caller decides, because by the time this fires the guild
				// may belong to a newer join than this one.
				if (onLibraryDestroy) return onLibraryDestroy();
				sidecar().send({ type: "disconnect", guildId: guild.id });
			},
		});

		/** Op 4 with no channel: leave the guild's voice entirely. */
		function leave() {
			adapter.sendPayload({
				op: 4,
				d: {
					guild_id: guild.id,
					channel_id: null,
					self_mute: false,
					self_deaf: deaf,
				},
			});
		}

		const timer = setTimeout(() => {
			settled = true;
			clearTimeout(leaveTimer);
			// Whatever half a session is left behind would wedge every later
			// attempt the same way, so this stands the guild back down before
			// giving up on it.
			leave();
			adapter.destroy();
			const missing = [
				sessionId ? null : "session id",
				endpoint ? null : "endpoint",
				token ? null : "token",
			]
				.filter(Boolean)
				.join(", ");
			reject(new Error(`Timed out joining voice in ${guild.id} (no ${missing})`));
		}, 15_000);

		function ready() {
			// Both halves are needed, and they arrive in either order.
			if (settled || !sessionId || !endpoint || !token) return;
			settled = true;
			clearTimeout(timer);
			if (connect()) return resolve();
			// It would sit in the channel, silent
			leave();
			adapter.destroy();
			reject(new Error("The voice sidecar is not running"));
		}

		/** Hand the sidecar the current credentials. */
		function connect() {
			if (!sessionId || !endpoint || !token) return false;
			const client = sidecar();
			const sent = client.send({
				type: "connect",
				guildId: guild.id,
				channelId,
				userId: userId as string,
				sessionId,
				endpoint,
				token,
				// Read now rather than when the join began: a guild that turned
				// voice commands on or off in between gets what it asked for.
				listen: guildListens(guild.id),
			});
			// Sent straight after connect rather than waiting for a ready
			// event: the sidecar queues commands per guild, so this is applied
			// before the first frame either way.
			client.send({ type: "setFades", guildId: guild.id, queueId: null, ...fadeSettings(guild.id) });
			client.send({ type: "setNormalize", guildId: guild.id, normalize: normalizesVolume(guild.id) });
			hooks.onReconnect?.();
			return sent;
		}

		function join() {
			if (settled) return;
			joining = true;
			const sent = adapter.sendPayload({
				op: 4,
				d: {
					guild_id: guild.id,
					channel_id: channel.id,
					self_mute: false,
					self_deaf: deaf,
				},
			});
			if (!sent) {
				settled = true;
				clearTimeout(timer);
				adapter.destroy();
				reject(new Error(`Shard for ${guild.id} is not available`));
			}
		}

		// Discord only mints a voice token for a *new* session. Asking to join
		// while the gateway still holds a voice state for this bot — a channel
		// move, or a restart that left the old state standing — is answered
		// with a state update and no server update, so the handshake never
		// completes. Standing the old session down first is what makes the
		// token arrive.
		if (guild.members.me?.voice.channelId) {
			leaving = true;
			leave();
			// The state update is the signal; this is only the backstop for a
			// leave the gateway never reports.
			leaveTimer = setTimeout(() => {
				leaving = false;
				join();
			}, VOICE_STATE_RESET_MS);
		} else {
			join();
		}

		leaveGateway = () => {
			clearTimeout(timer);
			clearTimeout(leaveTimer);
			leaving = false;
			leave();
			adapter.destroy();
			if (!settled) {
				settled = true;
				reject(new LeftVoiceError(guild.id));
			}
		};
	});
	return { connected, leave: () => leaveGateway() };
}

/** What a joined session hears about the bot being moved by someone else. */
export interface JoinHooks {
	/** The gateway put the bot in another channel. */
	onMoved?: (channelId: string) => void;
	/** The bot was disconnected from voice by someone else. */
	onRemoved?: () => void;
	/** The sidecar was just handed credentials, first time or after a move. */
	onReconnect?: () => void;
}

/** A join abandoned on purpose, which is not worth logging as a failure. */
export class LeftVoiceError extends Error {
	constructor(guildId: string) {
		super(`Left voice in ${guildId} before the join completed`);
	}
}
