import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Fleet, JoinRefused, fleetBin, helperInvite, helperModelArgs, helperVoiceArgs, parseFleetEvent, readFleetLine } from "../lib/fleet/fleet";
import { looksLikeBotToken, openToken, sealToken, tokenUserId } from "../lib/fleet/helpers";
import { scopeOf, scopedChannel, withVoiceScope } from "../lib/fleet/scope";
import { guildOfKey, helperKey, helperOfKey } from "../lib/voice/native";

/**
 * Helper bots: the token store, the voice scope that routes a command to the
 * bot in the caller's channel, and the fleet process itself.
 */

/** A token-shaped string for a made-up bot id. Not a real token. */
const fakeToken = (id = "123456789012345678") =>
	`${Buffer.from(id).toString("base64").replace(/=+$/, "")}.GhIjKl.${"a".repeat(27)}`;

describe("helper tokens", () => {
	const key = randomBytes(32);

	test("round-trip under the same key, and nowhere else", () => {
		const sealed = sealToken("secret-token", key);
		expect(sealed.startsWith("v1:")).toBe(true);
		expect(sealed).not.toContain("secret-token");
		expect(openToken(sealed, key)).toBe("secret-token");
		expect(openToken(sealed, randomBytes(32))).toBeNull();
		expect(openToken(sealed, null)).toBeNull();
	});

	test("a tampered token does not open", () => {
		const parts = sealToken("secret-token", key).split(":");
		const data = Buffer.from(parts[3] as string, "base64");
		data[0] = (data[0] as number) ^ 1;
		parts[3] = data.toString("base64");
		expect(openToken(parts.join(":"), key)).toBeNull();
	});

	test("sealing twice gives different text", () => {
		expect(sealToken("t", key)).not.toBe(sealToken("t", key));
	});

	test("bot tokens are told apart from other pasted things", () => {
		expect(looksLikeBotToken(fakeToken())).toBe(true);
		expect(tokenUserId(fakeToken("987654321098765432"))).toBe("987654321098765432");
		expect(looksLikeBotToken("123456789012345678")).toBe(false);
		expect(looksLikeBotToken("a.b")).toBe(false);
		expect(looksLikeBotToken("bm90IGFuIGlk.GhIjKl.abc")).toBe(false);
	});
});

describe("invites", () => {
	test("ask only for View Channel, Connect and Speak, for one server when named", () => {
		const url = new URL(helperInvite("111", "222"));
		expect(url.searchParams.get("client_id")).toBe("111");
		expect(url.searchParams.get("permissions")).toBe(String((1 << 10) | (1 << 20) | (1 << 21)));
		expect(url.searchParams.get("guild_id")).toBe("222");
		expect(url.searchParams.get("disable_guild_select")).toBe("true");
		expect(new URL(helperInvite("111")).searchParams.has("guild_id")).toBe(false);
	});
});

describe("helper voice flags", () => {
	test("a helper never keeps its recogniser loaded from start", () => {
		expect(helperVoiceArgs(["--voice-commands", "--recogniser-idle-minutes", "0"])).toEqual([
			"--voice-commands",
			"--recogniser-idle-minutes",
			"1",
		]);
		expect(helperVoiceArgs(["--recogniser-idle-minutes", "5"])).toEqual(["--recogniser-idle-minutes", "5"]);
	});
});

describe("voice scope", () => {
	test("names the caller's channel inside the command, for that server only", () => {
		expect(scopedChannel("g")).toBeNull();
		withVoiceScope({ guildId: "g", channelId: "c" }, () => {
			expect(scopedChannel("g")).toBe("c");
			expect(scopedChannel("other")).toBeNull();
		});
		expect(scopedChannel("g")).toBeNull();
	});

	test("survives awaits", async () => {
		await withVoiceScope({ guildId: "g", channelId: "c" }, async () => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			expect(scopedChannel("g")).toBe("c");
		});
	});

	test("is taken from a member in voice only", () => {
		expect(scopeOf({ guildId: "g", member: { voice: { channelId: "c" } } })).toEqual({ guildId: "g", channelId: "c" });
		expect(scopeOf({ guildId: "g", member: { voice: { channelId: null } } })).toBeNull();
		expect(scopeOf({ guildId: null, member: { voice: { channelId: "c" } } })).toBeNull();
	});

	test("connection names keep the server and the helper apart", () => {
		const key = helperKey("g", "h");
		expect(guildOfKey(key)).toBe("g");
		expect(helperOfKey(key)).toBe("h");
		expect(guildOfKey("g")).toBe("g");
		expect(helperOfKey("g")).toBeNull();
	});
});

describe("fleet events", () => {
	test("a helper's voice event is checked by the sidecar's schema", () => {
		const event = parseFleetEvent({
			type: "voice",
			botId: "b",
			event: { type: "finished", guildId: "g", queueId: "1", trackId: "x" },
		});
		expect(event.type).toBe("voice");
		expect(() => parseFleetEvent({ type: "voice", botId: "b", event: { type: "nonsense" } })).toThrow();
	});

	test("unknown events are refused", () => {
		expect(() => parseFleetEvent({ type: "explode" })).toThrow();
	});
});

const built = fleetBin.available();
describe("seats a join gave", () => {
	/** A fleet with a stand-in process: what it writes is kept, and frames are fed to it. */
	function fakeFleet() {
		const fleet = new Fleet();
		const written: { type: string; requestId?: string }[] = [];
		const inner = fleet as unknown as { child: unknown; consume(chunk: Buffer): void };
		inner.child = {
			stdin: {
				write: (frame: Buffer) => {
					written.push(JSON.parse(frame.subarray(4).toString("utf8")));
					return true;
				},
			},
		};
		const feed = (...events: object[]) =>
			inner.consume(
				Buffer.concat(
					events.map((event) => {
						const body = Buffer.from(JSON.stringify(event));
						const header = Buffer.alloc(4);
						header.writeUInt32BE(body.length, 0);
						return Buffer.concat([header, body]);
					}),
				),
			);
		return { fleet, written, feed };
	}
	const joined = (requestId: string) => ({
		type: "joined",
		requestId,
		botId: "b1",
		userId: "u1",
		guildId: "g1",
		channelId: "c1",
	});

	test("a seat is held until its left comes", async () => {
		const { fleet, written, feed } = fakeFleet();
		const join = fleet.join("g1", "c1");
		feed(joined(written[0]!.requestId!));
		await join;
		expect(fleet.isSeated("b1", "g1")).toBe(true);
		feed({ type: "left", botId: "b1", guildId: "g1", reason: "removed" });
		expect(fleet.isSeated("b1", "g1")).toBe(false);
	});

	test("a left in the same chunk as its joined is seen once the caller goes on", async () => {
		const { fleet, written, feed } = fakeFleet();
		const join = fleet.join("g1", "c1");
		feed(joined(written[0]!.requestId!), { type: "left", botId: "b1", guildId: "g1", reason: "removed" });
		const seat = await join;
		expect(fleet.isSeated(seat.botId, "g1")).toBe(false);
	});

	test("free helpers and taken channels are counted per server", () => {
		const { fleet, feed } = fakeFleet();
		const bot = (id: string, guildIds: string[], seats: [string, string][], state = "online") => ({
			id,
			state,
			error: null,
			userId: id,
			username: id,
			avatar: null,
			guildIds,
			seats: seats.map(([guildId, channelId]) => ({ guildId, channelId, ready: false })),
		});
		feed({
			type: "bots",
			bots: [
				bot("b1", ["g1", "g2"], [["g1", "c1"]]),
				bot("b2", ["g1"], []),
				bot("b3", ["g1"], [], "connecting"),
			],
		});
		expect(fleet.freeHelpers("g1")).toBe(1);
		expect(fleet.freeHelpers("g2")).toBe(1);
		expect(fleet.freeHelpers("g3")).toBe(0);
		expect(fleet.seatedChannels("g1")).toEqual(["c1"]);
		expect(fleet.seatedChannels("g2")).toEqual([]);
	});
});

const describeBuilt = built ? describe : describe.skip;
if (!built) console.warn(`skipping fleet process tests: ${fleetBin.path()} is not built`);

describeBuilt("the fleet process", () => {
	let fleet: Fleet | null = null;
	afterEach(() => {
		fleet?.stop();
		fleet = null;
	});

	function next(target: Fleet, type: string, timeoutMs = 5_000) {
		return new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timed out waiting for ${type}`)), timeoutMs);
			target.once(type, (payload) => {
				clearTimeout(timer);
				resolve(payload);
			});
		});
	}

	test("starts, takes an empty helper list and refuses a join with nobody free", async () => {
		fleet = new Fleet();
		const bots = next(fleet, "bots");
		fleet.start();
		expect(await bots).toEqual([]);
		const error = await fleet.join("g", "c").catch((e) => e);
		expect(error).toBeInstanceOf(JoinRefused);
		expect((error as JoinRefused).reason).toBe("noFreeBot");
		expect(fleet.busy()).toBe(false);
		expect(fleet.hasFreeHelper("g")).toBe(false);
	});
});

describe("helperModelArgs", () => {
	test("shares the recogniser and not the wake word by default", () => {
		expect(helperModelArgs({} as never)).toEqual(["--pool-recogniser"]);
	});
	test("each model can be pooled or separate on its own", () => {
		expect(helperModelArgs({ HELPER_WAKE_MODEL: "pooled", HELPER_RECOGNISER_MODEL: "pooled" } as never)).toEqual([
			"--pool-wake",
			"--pool-recogniser",
		]);
		expect(helperModelArgs({ HELPER_WAKE_MODEL: "pooled", HELPER_RECOGNISER_MODEL: "separate" } as never)).toEqual([
			"--pool-wake",
		]);
		expect(helperModelArgs({ HELPER_WAKE_MODEL: "separate", HELPER_RECOGNISER_MODEL: "separate" } as never)).toEqual([]);
	});
});

describe("readFleetLine", () => {
	const bot = "123456789012345678";
	const guild = "223456789012345678";
	test("names the helper, and does not take it for a server", () => {
		expect(readFleetLine(`[${bot}] logged in as Two`)).toEqual({ level: "info", text: `Helper ${bot}: logged in as Two` });
		expect(readFleetLine(`[${bot}] login refused: bad token`)).toEqual({ level: "warn", text: `Helper ${bot}: login refused: bad token` });
	});
	test("finds the server in what the helper's sidecar says", () => {
		expect(readFleetLine(`[${bot}] sidecar: [${guild}] voice: ready`)).toEqual({ level: "debug", text: `Helper ${bot}: voice: ready`, guild });
	});
	test("keeps a sidecar's commentary quiet, and its trouble not", () => {
		expect(readFleetLine(`[${bot}] sidecar: speech: kokoro said 12 chars of en in 30ms`).level).toBe("debug");
		expect(readFleetLine(`[${bot}] sidecar: voice commands: could not load the recogniser: gone`).level).toBe("warn");
	});
	test("leaves the fleet's own lines as they are", () => {
		expect(readFleetLine("amhra-fleet: shutting down")).toEqual({ level: "info", text: "amhra-fleet: shutting down" });
	});
});
