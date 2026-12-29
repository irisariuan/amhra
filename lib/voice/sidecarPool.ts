import { EventEmitter } from "node:events";
import type { SidecarCommand, SidecarEvent } from "./sidecar";

/**
 * Several voice sidecars at once, so the Rust binary can be upgraded one
 * server at a time.
 *
 * Normally there is one sidecar and this is a thin wrapper round it. When a new
 * binary is ready, `upgradeTo` starts it beside the old one. From then on every
 * server that joins voice is handed to the new one, while each server already
 * connected stays on the old one until it leaves voice. When the old one holds
 * no server any more it is stopped. Nobody's song is cut off: a server moves
 * over between sessions, not during one.
 *
 * It looks like a single sidecar to the rest of the bot: `send` routes a
 * command to the process holding its server (or to all of them when it names
 * none), and every process's events are re-emitted here, so listeners bound
 * once at boot keep hearing from processes started later.
 */

/** The part of a Sidecar the pool uses, so tests can hand it fakes. */
export interface SidecarProcess extends EventEmitter {
	start(): void;
	stop(): void;
	send(command: SidecarCommand): boolean;
	readonly running: boolean;
	readonly failing: boolean;
}

export interface PoolOptions {
	/** Starts nothing: the pool calls `start` itself. */
	make(binary: string): SidecarProcess;
	/** The protocol this bot speaks; a binary answering another is refused. */
	protocolVersion: number;
	/** How long a new binary gets to say hello. Models load before it does. */
	helloTimeoutMs?: number;
	log?(message: string): void;
}

interface Member {
	process: SidecarProcess;
	/** Which build it runs, as its binary path. */
	binary: string;
	/** Forwards its events; kept to unhook it when it goes. */
	forward: (payload: SidecarEvent) => void;
	/** Reports it exiting while it is the current one. */
	onExit: (code: number | null) => void;
	/** The protocol its last hello gave; unset before it says hello. */
	version?: number;
}

/** What `upgradeTo` reports. */
/** "slow": it said nothing before the timeout, which may say more about the machine than the build. */
export type UpgradeOutcome = "upgraded" | "same" | "refused" | "busy" | "slow";

export class SidecarPool extends EventEmitter {
	private current: Member | null = null;
	/** Older processes still holding servers, oldest first. */
	private readonly draining: Member[] = [];
	/** Which process holds each server's voice session. */
	private readonly owner = new Map<string, Member>();
	private upgrading = false;
	/** A binary being tried, not yet handed any server. */
	private candidate: Member | null = null;

	constructor(
		private binary: string,
		private readonly options: PoolOptions,
	) {
		super();
		// As on Sidecar: an "error" nobody listens for must not throw.
		this.on("error", () => {});
	}

	private log(message: string) {
		this.options.log?.(message);
	}

	private join(binary: string): Member {
		const process = this.options.make(binary);
		const member: Member = {
			process,
			binary,
			forward: (payload) => this.onEvent(member, payload),
			// Lets the upgrade notice a new build falling over (nativeUpgrade.ts).
			onExit: (code) => {
				if (member === this.current) this.emit("currentExited", binary, code);
			},
		};
		process.on("event", member.forward);
		process.on("exited", member.onExit);
		return member;
	}

	private leave(member: Member) {
		member.process.off("event", member.forward);
		member.process.off("exited", member.onExit);
		member.process.stop();
	}

	private onEvent(member: Member, payload: SidecarEvent) {
		if (payload.type === "hello") member.version = payload.version;
		// Its hello is passed on once it is promoted: listeners answer a hello
		// by sending state to every process, and it is not one of them yet.
		if (member === this.candidate) return;
		if (payload.type === "ready") {
			// Whoever reports a server ready holds it, even if the routing
			// table thought otherwise.
			this.owner.set(payload.guildId, member);
		} else if (payload.type === "disconnected" && payload.reason.startsWith("sidecar exited")) {
			// Only a dead process gives its servers up here. Other disconnects
			// (a moderator moving the bot) keep their queues in Rust for the
			// reconnect; a leave the bot asks for is handled in `send`.
			if (this.owner.get(payload.guildId) === member) this.owner.delete(payload.guildId);
		}
		this.emit(payload.type, payload);
		this.emit("event", payload);
		if (payload.type === "disconnected") this.retireIdle();
	}

	/** Stops every draining process that no longer holds a server. */
	private retireIdle() {
		let stoppedAny = false;
		for (let i = this.draining.length - 1; i >= 0; i--) {
			const member = this.draining[i];
			if (this.holds(member) > 0) continue;
			this.draining.splice(i, 1);
			this.leave(member);
			stoppedAny = true;
			this.log(`Old voice sidecar ${member.binary} has no servers left; stopped`);
		}
		if (stoppedAny) this.emit("retired");
	}

	private holds(member: Member): number {
		let n = 0;
		for (const m of this.owner.values()) if (m === member) n++;
		return n;
	}

	start() {
		if (this.current) return;
		this.current = this.join(this.binary);
		this.current.process.start();
	}

	private ensure(): Member {
		if (!this.current) this.start();
		return this.current as Member;
	}

	stop() {
		// A binary still being tried goes too; upgradeTo sees it gone.
		if (this.candidate) this.leave(this.candidate);
		this.candidate = null;
		for (const member of [this.current, ...this.draining]) {
			if (member) this.leave(member);
		}
		this.current = null;
		this.draining.length = 0;
		this.owner.clear();
	}

	get running(): boolean {
		return this.current?.process.running ?? false;
	}

	/** Whether the current process died, or never started, and is not back yet. */
	get failing(): boolean {
		return this.current?.process.failing ?? false;
	}

	/** The binary new sessions start on. */
	get currentBinary(): string {
		return this.binary;
	}

	/** Servers still on an older binary, for the status line. */
	get drainingServers(): number {
		return this.draining.reduce((n, m) => n + this.holds(m), 0);
	}

	/** The lowest protocol among live processes; 0 for one yet to say hello. */
	get oldestProtocol(): number {
		return Math.min(...[this.current, ...this.draining].filter((m): m is Member => !!m).map((m) => m.version ?? 0));
	}

	/** Servers whose session is on an older binary, still to move over. */
	guildsOnOldBuild(): Set<string> {
		const old = new Set<string>();
		for (const [guildId, member] of this.owner) if (member !== this.current) old.add(guildId);
		return old;
	}

	/** Servers with a voice session, on any process. */
	get guilds(): Set<string> {
		return new Set(this.owner.keys());
	}

	send(command: SidecarCommand): boolean {
		const current = this.ensure();
		if (!("guildId" in command) || typeof command.guildId !== "string") {
			// Settings and member preferences: every process needs them.
			let ok = current.process.send(command);
			for (const member of this.draining) ok = member.process.send(command) && ok;
			return ok;
		}
		if (command.type === "disconnect") {
			// The server is free from here: a rejoin goes to the newest binary,
			// and an old process left with nothing stops.
			const owner = this.owner.get(command.guildId) ?? current;
			this.owner.delete(command.guildId);
			const ok = owner.process.send(command);
			this.retireIdle();
			return ok;
		}
		let member = this.owner.get(command.guildId);
		if (!member) {
			member = current;
			// A new voice session belongs to the newest binary from the start.
			if (command.type === "connect") this.owner.set(command.guildId, member);
		}
		return member.process.send(command);
	}

	/** Wait for the next event of a given type for a guild, from any process. */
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

	/**
	 * Starts `binary` beside the running sidecar and, once it says hello in
	 * this bot's protocol, sends new sessions to it. Resolves "refused" when it
	 * exits or speaks another protocol, "slow" when it times out, and "busy"
	 * when the pool is stopped meanwhile; the old one carries on untouched
	 * either way.
	 */
	async upgradeTo(binary: string): Promise<UpgradeOutcome> {
		if (binary === this.binary) return "same";
		if (this.upgrading) return "busy";
		this.upgrading = true;
		const candidate = this.join(binary);
		this.candidate = candidate;
		let timedOut = false;
		try {
			const hello = await new Promise<Extract<SidecarEvent, { type: "hello" }> | null>((resolve) => {
				const timer = setTimeout(() => {
					timedOut = true;
					done(null);
				}, this.options.helloTimeoutMs ?? 120_000);
				const onHello = (payload: Extract<SidecarEvent, { type: "hello" }>) => done(payload);
				const onExit = () => done(null);
				function done(value: Extract<SidecarEvent, { type: "hello" }> | null) {
					clearTimeout(timer);
					candidate.process.off("hello", onHello);
					candidate.process.off("exited", onExit);
					resolve(value);
				}
				candidate.process.on("hello", onHello);
				candidate.process.on("exited", onExit);
				candidate.process.start();
			});
			if (this.candidate !== candidate) {
				// The pool was stopped while it started; stop() already let it go.
				this.log("Voice sidecars stopped during an upgrade; the new one is not used");
				// Nothing wrong with the build: it can be tried again.
				return "busy";
			}
			if (!hello || hello.version !== this.options.protocolVersion) {
				this.leave(candidate);
				this.log(
					hello
						? `New voice sidecar speaks protocol ${hello.version}, not ${this.options.protocolVersion}; keeping the old one`
						: timedOut
						? "New voice sidecar did not say hello in time; keeping the old one"
						: "New voice sidecar did not start; keeping the old one",
				);
				return timedOut ? "slow" : "refused";
			}
			const old = this.current;
			this.current = candidate;
			this.candidate = null;
			this.binary = binary;
			this.emit("hello", hello);
			this.emit("event", hello);
			if (old) {
				this.draining.push(old);
				this.retireIdle();
			}
			this.log(
				`Voice sidecar upgraded to ${binary}; ${this.drainingServers} server(s) stay on the old one until they leave voice`,
			);
			return "upgraded";
		} finally {
			this.candidate = null;
			this.upgrading = false;
		}
	}
}
