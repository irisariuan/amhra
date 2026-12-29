import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { SidecarCommand, SidecarEvent } from "../lib/voice/sidecar";
import { SidecarPool, type SidecarProcess } from "../lib/voice/sidecarPool";

/**
 * Moving servers to a new voice binary one at a time. The processes are
 * fakes that record what they were sent and say what the test tells them to.
 */

class Fake extends EventEmitter implements SidecarProcess {
	sent: SidecarCommand[] = [];
	started = false;
	stopped = false;
	failing = false;
	constructor(readonly binary: string) {
		super();
	}
	start() {
		this.started = true;
	}
	stop() {
		this.stopped = true;
	}
	send(command: SidecarCommand) {
		this.sent.push(command);
		return true;
	}
	get running() {
		return this.started && !this.stopped;
	}
	say(payload: SidecarEvent) {
		this.emit(payload.type, payload);
		this.emit("event", payload);
	}
}

function pool(onStart: (fake: Fake) => void = () => {}) {
	const made: Fake[] = [];
	const p = new SidecarPool("old", {
		make(binary) {
			const fake = new Fake(binary);
			const start = fake.start.bind(fake);
			fake.start = () => {
				start();
				onStart(fake);
			};
			made.push(fake);
			return fake;
		},
		protocolVersion: 2,
		helloTimeoutMs: 50,
	});
	p.start();
	return { p, made };
}

const connect = (guildId: string): SidecarCommand =>
	({ type: "connect", guildId, channelId: "c", userId: "u", sessionId: "s", endpoint: "e", token: "t", listen: false }) as SidecarCommand;
const sayHello = (version = 2) => (fake: Fake) => {
	if (fake.binary !== "old") queueMicrotask(() => fake.say({ type: "hello", version, pid: 1 }));
};

describe("one sidecar", () => {
	test("sends everything to it and passes its events on", () => {
		const { p, made } = pool();
		const heard: SidecarEvent[] = [];
		p.on("ready", (e) => heard.push(e));
		p.send(connect("a"));
		made[0].say({ type: "ready", guildId: "a", daveVersion: 1 });
		expect(made[0].sent).toHaveLength(1);
		expect(heard).toHaveLength(1);
		expect([...p.guilds]).toEqual(["a"]);
	});
});

describe("upgrading per server", () => {
	test("a server in voice stays on the old binary; a new one joins the new", async () => {
		const { p, made } = pool(sayHello());
		p.send(connect("busy"));
		made[0].say({ type: "ready", guildId: "busy", daveVersion: 1 });

		expect(await p.upgradeTo("new")).toBe("upgraded");
		const [old, next] = made;
		p.send({ type: "play", guildId: "busy" } as SidecarCommand);
		p.send(connect("fresh"));
		expect(old.sent.map((c) => c.type)).toEqual(["connect", "play"]);
		expect(next.sent.map((c) => c.type)).toEqual(["connect"]);
		expect(p.drainingServers).toBe(1);
		expect([...p.guildsOnOldBuild()]).toEqual(["busy"]);
		expect(old.stopped).toBe(false);
	});

	test("the old binary stops once its last server leaves voice, and that server rejoins on the new", async () => {
		const { p, made } = pool(sayHello());
		p.send(connect("busy"));
		made[0].say({ type: "ready", guildId: "busy", daveVersion: 1 });
		await p.upgradeTo("new");
		const [old, next] = made;
		const heard: string[] = [];
		p.on("disconnected", (e) => heard.push(e.guildId));
		p.send({ type: "disconnect", guildId: "busy" } as SidecarCommand);
		expect(old.stopped).toBe(true);
		expect(old.sent.at(-1)?.type).toBe("disconnect");
		// A quick rejoin, before the old one has even answered.
		p.send(connect("busy"));
		expect(next.sent.map((c) => c.type)).toEqual(["connect"]);
		// Its late answer is not passed on, so it can't touch the rejoin.
		old.say({ type: "disconnected", guildId: "busy", reason: "asked to leave" });
		expect(heard).toEqual([]);
	});

	test("says when an old binary retires, so its settings can be sent again", async () => {
		const { p, made } = pool(sayHello());
		p.send(connect("busy"));
		made[0].say({ type: "ready", guildId: "busy", daveVersion: 1 });
		await p.upgradeTo("new");
		let retired = 0;
		p.on("retired", () => retired++);
		made[0].say({ type: "disconnected", guildId: "busy", reason: "Closed" });
		expect(retired).toBe(0);
		p.send({ type: "disconnect", guildId: "busy" } as SidecarCommand);
		expect(made[0].stopped).toBe(true);
		expect(retired).toBe(1);
	});

	test("a server moved by a moderator reconnects on the old binary, which still has its queues", async () => {
		const { p, made } = pool(sayHello());
		p.send(connect("busy"));
		made[0].say({ type: "ready", guildId: "busy", daveVersion: 1 });
		await p.upgradeTo("new");
		const [old, next] = made;
		old.say({ type: "disconnected", guildId: "busy", reason: "Closed" });
		expect(old.stopped).toBe(false);
		p.send(connect("busy"));
		expect(old.sent.map((c) => c.type)).toEqual(["connect", "connect"]);
		expect(next.sent).toHaveLength(0);
	});

	test("a server whose old binary died moves to the new one", async () => {
		const { p, made } = pool(sayHello());
		p.send(connect("busy"));
		made[0].say({ type: "ready", guildId: "busy", daveVersion: 1 });
		await p.upgradeTo("new");
		const [old, next] = made;
		old.say({ type: "disconnected", guildId: "busy", reason: "sidecar exited (1)" });
		expect(old.stopped).toBe(true);
		p.send(connect("busy"));
		expect(next.sent.map((c) => c.type)).toEqual(["connect"]);
	});

	test("says when the current binary exits, so a bad build can be backed out", async () => {
		const { p, made } = pool(sayHello());
		await p.upgradeTo("new");
		const heard: string[] = [];
		p.on("currentExited", (binary: string) => heard.push(binary));
		made[0].emit("exited", 1);
		made[1].emit("exited", 1);
		expect(heard).toEqual(["new"]);
		expect(await p.upgradeTo("previous")).toBe("upgraded");
		expect(made[1].stopped).toBe(true);
	});

	test("with no server in voice the old binary stops at once", async () => {
		const { p, made } = pool(sayHello());
		expect(await p.upgradeTo("new")).toBe("upgraded");
		expect(made[0].stopped).toBe(true);
		expect(p.currentBinary).toBe("new");
	});

	test("settings with no server go to every running binary", async () => {
		const { p, made } = pool(sayHello());
		p.send(connect("busy"));
		made[0].say({ type: "ready", guildId: "busy", daveVersion: 1 });
		await p.upgradeTo("new");
		p.send({ type: "setMemberLanguage", userId: "u", language: null });
		expect(made[0].sent.at(-1)?.type).toBe("setMemberLanguage");
		expect(made[1].sent.at(-1)?.type).toBe("setMemberLanguage");
	});

	test("listeners hear the new binary's hello only once it is in use", async () => {
		const { p } = pool(sayHello());
		let sentOnHello = 0;
		p.on("hello", () => {
			sentOnHello++;
			p.send({ type: "setMemberLanguage", userId: "u", language: null });
		});
		await p.upgradeTo("new");
		expect(sentOnHello).toBe(1);
	});

	test("the oldest protocol counts an old process still holding a server", async () => {
		const { p, made } = pool(sayHello());
		made[0].say({ type: "hello", version: 1, pid: 1 });
		p.send(connect("busy"));
		made[0].say({ type: "ready", guildId: "busy", daveVersion: 1 });
		expect(p.oldestProtocol).toBe(1);
		await p.upgradeTo("new");
		expect(p.oldestProtocol).toBe(1);
		p.send({ type: "disconnect", guildId: "busy" } as SidecarCommand);
		expect(p.oldestProtocol).toBe(2);
	});

	test("a binary that never says hello is reported slow and the old one carries on", async () => {
		const { p, made } = pool();
		expect(await p.upgradeTo("new")).toBe("slow");
		expect(made[1].stopped).toBe(true);
		expect(made[0].stopped).toBe(false);
		expect(p.currentBinary).toBe("old");
	});

	test("a binary that speaks another protocol is refused", async () => {
		const { p, made } = pool(sayHello(3));
		expect(await p.upgradeTo("new")).toBe("refused");
		expect(made[0].stopped).toBe(false);
	});

	test("a binary that exits while starting is refused", async () => {
		const { p } = pool((fake) => {
			if (fake.binary !== "old") queueMicrotask(() => fake.emit("exited", 1));
		});
		expect(await p.upgradeTo("new")).toBe("refused");
	});

	test("the binary already running is not started again", async () => {
		const { p, made } = pool();
		expect(await p.upgradeTo("old")).toBe("same");
		expect(made).toHaveLength(1);
	});
});
