import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { readProgramLine } from "../log/entry";
import { logger } from "../log/logger";
import { cacheDir } from "../voice/cache";
import { nativeBinary } from "../voice/nativeBinary";
import { parseEvent, sidecarBin, type SidecarCommand, type SidecarEvent } from "../voice/sidecar";
import { readSetting, type Setting } from "../setting";
import { voiceCommandArgs } from "../voice/voiceSetting";

/**
 * Which voice command models the helpers share through one model server
 * (pooled) instead of each loading its own: by default the recogniser, the
 * big one, and not the wake word, which is small and hears everyone.
 */
export function helperModelArgs(setting: Setting = readSetting()): string[] {
	const args: string[] = [];
	if (setting.HELPER_WAKE_MODEL === "pooled") args.push("--pool-wake");
	if (setting.HELPER_RECOGNISER_MODEL !== "separate") args.push("--pool-recogniser");
	return args;
}
import type {
	BotConfig,
	BotStatus,
	FleetCommand as WireCommand,
	FleetEvent as WireEvent,
} from "../../rust/amhra-fleet/bindings/fleet";

const log = logger("helpers");

/**
 * A line the fleet wrote. Unlike the sidecar's, one that starts with an id in
 * brackets is about that helper, not a server; what the helper's own sidecar
 * said comes after it, and may name one.
 */
export function readFleetLine(line: string) {
	const [, bot, said = ""] = /^\[(\d{15,21})\]\s*(.*)$/.exec(line.trim()) ?? [];
	if (!bot) return readProgramLine(line);
	const own = said.replace(/^sidecar: /, "");
	const { level, text, guild } = readProgramLine(own);
	// What a sidecar says without trouble is a running commentary, one line per phrase spoken
	const quiet = own !== said && level === "info";
	return { level: quiet ? ("debug" as const) : level, text: `Helper ${bot}: ${text}`, ...(guild ? { guild } : {}) };
}

function relayFleetLine(line: string) {
	const { level, text, guild } = readFleetLine(line);
	log.at(level, text, { guild });
}

/**
 * Client for `amhra-fleet`, the Rust process that runs the helper bots.
 *
 * The main bot plays in one voice channel per server. Helpers are extra bot
 * accounts that play in the others at the same time. The fleet logs them in,
 * picks a free one when asked for a channel, and runs a sidecar for each, so a
 * helper plays exactly as the main bot does. Everything a person sees — the
 * queue, the replies — stays here, and drives a helper with the sidecar's own
 * commands through `voice`.
 *
 * Same framing as the sidecar: length-prefixed JSON over stdin and stdout.
 */

export const FLEET_PROTOCOL_VERSION = 1;

/**
 * The main bot's voice command flags, for a helper's sidecar. Each helper
 * loads its own recogniser, so a helper never keeps one loaded from start
 * (`--recogniser-idle-minutes 0`): it loads it when its call starts listening
 * and lets it go a minute after, and one in a server that does not listen
 * never loads it.
 */
export function helperVoiceArgs(args = voiceCommandArgs()): string[] {
	const at = args.indexOf("--recogniser-idle-minutes");
	if (at >= 0 && args[at + 1] === "0") args[at + 1] = "1";
	return args;
}
const MIN_BACKOFF_MS = 1_000;
/** How long the fleet must stay up before a crash restarts it at the shortest delay again. */
const STABLE_UPTIME_MS = 10 * 60_000;
const MAX_BACKOFF_MS = 60_000;
/** Longer than the fleet's own join timeout, so its answer always lands first. */
const JOIN_WAIT_MS = 20_000;

export type HelperStatus = BotStatus;
export type FleetCommand = WireCommand;

const botStatus = z.object({
	id: z.string(),
	state: z.enum(["connecting", "online", "failed"]),
	error: z.string().nullable(),
	userId: z.string().nullable(),
	username: z.string().nullable(),
	avatar: z.string().nullable(),
	guildIds: z.array(z.string()),
	seats: z.array(z.object({ guildId: z.string(), channelId: z.string(), ready: z.boolean() })),
});

const leaveReason = z.enum(["asked", "moved", "removed", "sidecarExited", "botGone"]);

/** The fleet's events. A helper's voice event is checked by the sidecar's own schema. */
const event = z.discriminatedUnion("type", [
	z.object({ type: z.literal("hello"), version: z.number(), pid: z.number() }),
	z.object({ type: z.literal("bots"), bots: z.array(botStatus) }),
	z.object({
		type: z.literal("joined"),
		requestId: z.string(),
		botId: z.string(),
		userId: z.string(),
		guildId: z.string(),
		channelId: z.string(),
	}),
	z.object({
		type: z.literal("joinFailed"),
		requestId: z.string(),
		guildId: z.string(),
		reason: z.enum(["noFreeBot", "timedOut", "botLost"]),
	}),
	z.object({ type: z.literal("left"), botId: z.string(), guildId: z.string(), reason: leaveReason }),
	z.object({ type: z.literal("voice"), botId: z.string(), event: z.unknown().transform((value) => parseEvent(value)) }),
	z.object({ type: z.literal("error"), botId: z.string().nullable(), message: z.string() }),
]);

export type FleetEvent = z.infer<typeof event>;
export type LeaveReason = z.infer<typeof leaveReason>;

/** True only when the two types are each other. */
type SameShape<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/**
 * Fails to compile when the schema above and the Rust enum drift apart.
 * Regenerate with `cargo test --manifest-path rust/Cargo.toml -p amhra-fleet`.
 */
const sameShape: SameShape<FleetEvent, WireEvent> = true;
void sameShape;

export function parseFleetEvent(payload: unknown): FleetEvent {
	return event.parse(payload);
}

export const fleetBin = nativeBinary(
	// Used whenever helpers are configured; the voice path decides the rest.
	() => true,
	() => undefined,
	"amhra-fleet",
);

/** Where a join landed. */
export interface HelperSeat {
	botId: string;
	userId: string;
}

export class JoinRefused extends Error {
	constructor(readonly reason: "noFreeBot" | "timedOut" | "botLost" | "notRunning") {
		super(`No helper could join (${reason})`);
	}
}

/**
 * The running fleet, restarted if it dies.
 *
 * Emits `left` ({ botId, guildId, reason }) when a helper is out of a channel
 * for any reason, `voice` ({ botId, event }) for each helper sidecar event,
 * and `bots` when the helper list changes.
 */
export class Fleet extends EventEmitter {
	private child: ChildProcessWithoutNullStreams | null = null;
	private pending = Buffer.alloc(0);
	private backoff = MIN_BACKOFF_MS;
	private startedAt = 0;
	private stopping = false;
	private bots: HelperStatus[] = [];
	private configs: BotConfig[] = [];
	private readonly joins = new Map<
		string,
		{ resolve: (seat: HelperSeat) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
	>();
	/**
	 * Seats handed to a caller and not left since, as `guild:bot`. A `left` can
	 * come in the same chunk as its `joined`, before the caller's await goes on.
	 */
	private readonly seated = new Set<string>();
	/** Which build is running, to tell when a newer one was staged. */
	binary: string | null = null;

	constructor() {
		super();
		this.on("error", () => {});
	}

	get running() {
		return this.child !== null;
	}

	/** The last helper list the fleet sent. */
	status(): HelperStatus[] {
		return this.bots;
	}

	/** Whether a seat that {@link join} gave is still held, or has left since. */
	isSeated(botId: string, guildId: string): boolean {
		return this.seated.has(`${guildId}:${botId}`);
	}

	/**
	 * Whether any helper is seated anywhere: restarting now would cut it off.
	 * A seat `resting` names does not count: a 24/7 channel with nobody in it.
	 */
	busy(resting: (guildId: string, channelId: string) => boolean = () => false): boolean {
		return (
			this.bots.some((bot) => bot.seats.some((seat) => !resting(seat.guildId, seat.channelId))) ||
			this.joins.size > 0
		);
	}

	/** Whether some helper could be sent to this server now. */
	hasFreeHelper(guildId: string): boolean {
		return this.freeHelpers(guildId) > 0;
	}

	/** How many helpers could be sent to this server now. */
	freeHelpers(guildId: string): number {
		if (!this.running) return 0;
		return this.bots.filter(
			(bot) =>
				bot.state === "online" &&
				bot.guildIds.includes(guildId) &&
				!bot.seats.some((seat) => seat.guildId === guildId),
		).length;
	}

	/** The channels of this server a helper is seated in, or being seated in. */
	seatedChannels(guildId: string): string[] {
		return this.bots.flatMap((bot) =>
			bot.seats.filter((seat) => seat.guildId === guildId).map((seat) => seat.channelId),
		);
	}

	start() {
		if (this.child) return;
		this.stopping = false;
		const binary = fleetBin.path();
		// Each helper's sidecar hears voice commands for itself, with the same
		// wake word and recogniser as the main bot's.
		const args = ["--sidecar", sidecarBin.path(), ...helperModelArgs(), "--", "--cache-dir", cacheDir(), ...helperVoiceArgs()];
		const clients = `${process.cwd()}/data/youtube-clients.json`;
		if (existsSync(clients)) args.push("--profiles", clients);
		log.debug(`Starting the helper fleet: ${binary}`);
		const child = spawn(binary, args, { stdio: ["pipe", "pipe", "pipe"] });
		this.child = child;
		this.binary = binary;
		this.startedAt = Date.now();

		child.stdin.on("error", (error) => log.warn("Could not write to the helper fleet", { error }));
		child.stdout.on("data", (chunk: Buffer) => this.consume(chunk));
		child.stderr.on("data", (chunk: Buffer) => {
			for (const line of chunk.toString().split("\n")) {
				if (line.trim()) relayFleetLine(line);
			}
		});
		child.on("error", (error) => log.error(`The helper fleet failed to run: ${binary}`, { error }));
		child.on("close", (code) => {
			if (this.child !== child) return;
			this.child = null;
			this.pending = Buffer.alloc(0);
			// Every seat went with it.
			for (const bot of this.bots) {
				for (const seat of bot.seats) {
					this.emit("left", { botId: bot.id, guildId: seat.guildId, reason: this.stopping ? "restarted" : "sidecarExited" });
				}
			}
			this.bots = [];
			this.seated.clear();
			this.emit("bots", this.bots);
			for (const [requestId, join] of this.joins) {
				clearTimeout(join.timer);
				join.reject(new JoinRefused("botLost"));
				this.joins.delete(requestId);
			}
			if (this.stopping) return;
			if (Date.now() - this.startedAt >= STABLE_UPTIME_MS) this.backoff = MIN_BACKOFF_MS;
			log.warn(`The helper fleet exited (${code}), restarting in ${this.backoff}ms`);
			setTimeout(() => {
				if (!this.stopping) this.start();
			}, this.backoff);
			this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
		});
	}

	stop() {
		this.stopping = true;
		const child = this.child;
		if (!child) return;
		this.send({ type: "shutdown" });
		child.stdin.end();
		setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}, 5_000).unref();
	}

	/** Stop and start again, on whatever build `fleetBin` points at now. */
	restart() {
		const child = this.child;
		if (!child) return this.start();
		child.once("close", () => {
			this.backoff = MIN_BACKOFF_MS;
			this.start();
		});
		this.stop();
	}

	/** The helpers to keep logged in. Sent again on every start. */
	setBots(configs: BotConfig[]) {
		this.configs = configs;
		if (this.child) this.send({ type: "setBots", bots: configs });
	}

	send(command: FleetCommand) {
		const child = this.child;
		if (!child) return false;
		const payload = Buffer.from(JSON.stringify(command), "utf8");
		const header = Buffer.alloc(4);
		header.writeUInt32BE(payload.length, 0);
		return child.stdin.write(Buffer.concat([header, payload]));
	}

	/** A playback command for one helper. */
	voice(botId: string, command: SidecarCommand) {
		return this.send({ type: "voice", botId, command });
	}

	/**
	 * A command for every helper's sidecar that is running, such as a
	 * setting. One whose sidecar is not running drops it, and is told again
	 * on its next `hello`.
	 */
	broadcast(command: SidecarCommand) {
		for (const bot of this.bots) this.voice(bot.id, command);
	}

	/**
	 * Seat a free helper in this channel, listening for voice commands if
	 * `listen`. Rejects with {@link JoinRefused}.
	 */
	join(guildId: string, channelId: string, listen = false): Promise<HelperSeat> {
		if (!this.child) return Promise.reject(new JoinRefused("notRunning"));
		const requestId = randomUUID();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.joins.delete(requestId);
				reject(new JoinRefused("timedOut"));
			}, JOIN_WAIT_MS);
			this.joins.set(requestId, { resolve, reject, timer });
			this.send({ type: "join", requestId, guildId, channelId, listen });
		});
	}

	leave(botId: string, guildId: string) {
		this.send({ type: "leave", botId, guildId });
	}

	private consume(chunk: Buffer) {
		this.pending = Buffer.concat([this.pending, chunk]);
		for (;;) {
			if (this.pending.length < 4) return;
			const length = this.pending.readUInt32BE(0);
			if (this.pending.length < 4 + length) return;
			const body = this.pending.subarray(4, 4 + length);
			this.pending = this.pending.subarray(4 + length);
			let parsed: FleetEvent;
			try {
				parsed = parseFleetEvent(JSON.parse(body.toString("utf8")));
			} catch (error) {
				log.error(`Unrecognised fleet event: ${body.toString("utf8").slice(0, 200)}`, { error });
				continue;
			}
			this.handle(parsed);
		}
	}

	private handle(payload: FleetEvent) {
		switch (payload.type) {
			case "hello":
				if (payload.version !== FLEET_PROTOCOL_VERSION) {
					log.warn(`The helper fleet speaks protocol ${payload.version}, this bot speaks ${FLEET_PROTOCOL_VERSION}`);
				}
				log.info(`Helper fleet ready (pid ${payload.pid})`);
				this.send({ type: "setBots", bots: this.configs });
				break;
			case "bots":
				this.bots = payload.bots;
				this.emit("bots", this.bots);
				break;
			case "joined": {
				const join = this.joins.get(payload.requestId);
				if (!join) {
					// Nobody is waiting any more: give the seat back.
					this.leave(payload.botId, payload.guildId);
					break;
				}
				clearTimeout(join.timer);
				this.joins.delete(payload.requestId);
				this.seated.add(`${payload.guildId}:${payload.botId}`);
				join.resolve({ botId: payload.botId, userId: payload.userId });
				break;
			}
			case "joinFailed": {
				const join = this.joins.get(payload.requestId);
				if (!join) break;
				clearTimeout(join.timer);
				this.joins.delete(payload.requestId);
				join.reject(new JoinRefused(payload.reason));
				break;
			}
			case "left":
				this.seated.delete(`${payload.guildId}:${payload.botId}`);
				// Told to stop, it gives up every seat first
				this.emit("left", this.stopping ? { ...payload, reason: "restarted" } : payload);
				break;
			case "voice":
				this.emit("voice", payload as { botId: string; event: SidecarEvent });
				break;
			case "error":
				log.error(`Helper fleet error${payload.botId ? ` (${payload.botId})` : ""}: ${payload.message}`);
				break;
		}
	}
}

let shared: Fleet | null = null;

/** The fleet, if it was started. */
export function runningFleet(): Fleet | null {
	return shared;
}

/**
 * The fleet, started on first use. Helpers need both Rust binaries: the fleet
 * for the logins and the sidecar for the audio.
 */
export function fleet(): Fleet | null {
	if (shared) return shared;
	if (!fleetBin.available() || !sidecarBin.available()) return null;
	shared = new Fleet();
	shared.start();
	return shared;
}

export function stopFleet() {
	shared?.stop();
	shared = null;
}

/**
 * Restart the fleet on a newer build once no helper is playing. Called from
 * the upgrade sweep: the main bot's own binary moves per server, but a
 * helper's music lives in the fleet's process, so it moves when they are all
 * quiet (`resting` as in {@link Fleet.busy}). A maintenance window restarts the whole bot, fleet included.
 */
export function sweepFleetUpgrade(resting?: (guildId: string, channelId: string) => boolean) {
	const running = shared;
	if (!running?.running || !running.binary) return;
	const latest = fleetBin.path();
	if (latest === running.binary || !existsSync(latest) || running.busy(resting)) return;
	log.info(`No helper is playing: moving the helper fleet to ${latest}`);
	running.restart();
}

/**
 * The invite link that adds one helper to a server: to this one when named,
 * otherwise to one the person picks. Asks for View Channel, Connect and
 * Speak, nothing else.
 */
export function helperInvite(userId: string, guildId?: string): string {
	const permissions = (1n << 10n) | (1n << 20n) | (1n << 21n);
	const query = new URLSearchParams({
		client_id: userId,
		scope: "bot",
		permissions: permissions.toString(),
	});
	if (guildId) {
		query.set("guild_id", guildId);
		query.set("disable_guild_select", "true");
	}
	return `https://discord.com/oauth2/authorize?${query}`;
}
