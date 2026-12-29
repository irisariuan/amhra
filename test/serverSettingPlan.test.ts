import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	GLOBAL_SERVER_ID,
	guildSetting,
	replaceGuildSetting,
	setGuildSetting,
	useGuildSettingFile,
} from "../lib/guildSetting";
import { serverLocked, serverValue } from "../lib/serverSetting";
import {
	applyServerPatch,
	flagsFor,
	mayChange,
	NO_FLAGS,
	parseRoles,
	resolveServerValue,
	SERVER_CHUNK_KEYS,
	SERVER_SETTING_KEYS,
	parseServerValue,
	refuseChannels,
	SERVER_SETTINGS,
	storedValue,
	type RoleFlag,
	type ServerActor,
	type StoredLevel,
} from "../lib/serverSettingPlan";

/**
 * Three levels can set a server's settings (global, server, member), and
 * three kinds of people can change them (web admin, server admin, roles with
 * flags). These are the rules of who wins and who may.
 */

const webAdmin: ServerActor = { webAdmin: true, admin: false, flags: NO_FLAGS };
const admin: ServerActor = { webAdmin: false, admin: true, flags: NO_FLAGS };
const withFlags = (...flags: RoleFlag[]): ServerActor => ({
	webAdmin: false,
	admin: false,
	flags: new Set(flags),
});
const ROLE = "111111111111111111";

describe("which value a server runs with", () => {
	test("the server's choice beats the global one, which beats setting.json and the built-in", () => {
		expect(resolveServerValue("autoLeaveMs", {}, {}, {})).toBe(15 * 60 * 1000);
		expect(resolveServerValue("autoLeaveMs", {}, {}, { AUTO_LEAVE: 5000 })).toBe(5000);
		expect(resolveServerValue("autoLeaveMs", { autoLeaveMs: 4000 }, {}, { AUTO_LEAVE: 5000 })).toBe(4000);
		expect(
			resolveServerValue("autoLeaveMs", { autoLeaveMs: 4000 }, { autoLeaveMs: 3000 }, { AUTO_LEAVE: 5000 }),
		).toBe(3000);
	});

	test("a choice of false or 0 is a choice, not a gap to fall through", () => {
		expect(resolveServerValue("mentionCommands", {}, { mentionCommands: false })).toBe(false);
		expect(resolveServerValue("crossfadeMs", { crossfadeMs: 2000 }, { crossfadeMs: 0 })).toBe(0);
		expect(resolveServerValue("normalizeVolume", {}, {})).toBe(false);
		expect(resolveServerValue("normalizeVolume", {}, {}, { NORMALIZE_VOLUME: true })).toBe(true);
	});

	test("a global lock makes every server run the global value", () => {
		const global = { autoJoin: false, locked: ["autoJoin"] };
		expect(resolveServerValue("autoJoin", global, { autoJoin: true })).toBe(false);
	});

	test("a lock on one server keeps that server's value", () => {
		expect(resolveServerValue("autoJoin", {}, { autoJoin: true, locked: ["autoJoin"] })).toBe(true);
	});

	test("language has no default: unset means each member's own", () => {
		expect(resolveServerValue("language", {}, {})).toBeUndefined();
	});

	test("every setting belongs to a chunk that exists", () => {
		for (const key of SERVER_SETTING_KEYS) {
			expect(SERVER_CHUNK_KEYS).toContain(SERVER_SETTINGS[key].chunk);
		}
	});
});

describe("who may change a server's settings", () => {
	test("an admin changes any chunk; a role only the chunks it was given", () => {
		expect(mayChange(admin, "autoJoin", {})).toBe(true);
		expect(mayChange(withFlags("voice"), "autoJoin", {})).toBe(true);
		expect(mayChange(withFlags("voice"), "crossfadeMs", {})).toBe(false);
		expect(mayChange(withFlags(), "autoJoin", {})).toBe(false);
	});

	test("a lock stops everyone but a web admin", () => {
		const global = { locked: ["autoJoin"] };
		expect(mayChange(admin, "autoJoin", global)).toBe(false);
		expect(mayChange(admin, "loop", {}, { locked: ["loop"] })).toBe(false);
		expect(mayChange(webAdmin, "autoJoin", global)).toBe(true);
	});

	test("a patch outside the actor's chunks is refused whole", () => {
		const result = applyServerPatch(
			{},
			{ values: { autoJoin: true, crossfadeMs: 500 } },
			withFlags("voice"),
			"server",
			{},
		);
		expect(result).toMatchObject({ status: 403 });
	});

	test("values are set, unset and checked", () => {
		const current = { autoJoin: true, crossfadeMs: 500 };
		expect(
			applyServerPatch(current, { values: { loop: true }, unset: ["crossfadeMs"] }, admin, "server", {}),
		).toEqual({ next: { autoJoin: true, loop: true } });
		for (const values of [
			{ crossfadeMs: -1 },
			{ crossfadeMs: 1.5 },
			{ crossfadeMs: "500" },
			{ language: "fr" },
			{ autoJoin: "yes" },
			{ PORT: 1 },
		]) {
			expect(applyServerPatch(current, { values }, admin, "server", {})).toMatchObject({ status: 400 });
		}
	});

	test("unsetting a locked setting is refused too", () => {
		const server = { autoJoin: true, locked: ["autoJoin"] };
		expect(applyServerPatch(server, { unset: ["autoJoin"] }, admin, "server", {})).toMatchObject({
			status: 403,
		});
		expect(applyServerPatch(server, { unset: ["autoJoin"] }, webAdmin, "server", {})).toEqual({
			next: { locked: ["autoJoin"] },
		});
	});

	test("only a web admin locks, or touches the every-server level", () => {
		expect(applyServerPatch({}, { locked: ["loop"] }, admin, "server", {})).toMatchObject({ status: 403 });
		expect(applyServerPatch({}, { values: { loop: true } }, admin, "global", {})).toMatchObject({
			status: 403,
		});
		expect(applyServerPatch({}, { locked: ["loop"], values: { loop: true } }, webAdmin, "global", {})).toEqual({
			next: { loop: true, locked: ["loop"] },
		});
		expect(applyServerPatch({}, { locked: ["PORT"] }, webAdmin, "global", {})).toMatchObject({ status: 400 });
	});

	test("roles are changed by admins and by the roles flag, not by other flags", () => {
		const roles = { [ROLE]: ["voice", "chat"] };
		expect(applyServerPatch({}, { roles }, admin, "server", {})).toEqual({
			next: { roles: { [ROLE]: ["voice", "chat"] } },
		});
		expect(applyServerPatch({}, { roles }, withFlags("roles"), "server", {})).toMatchObject({
			status: 403,
		});
		expect(
			applyServerPatch({}, { roles: { [ROLE]: ["voice"] } }, withFlags("roles", "voice"), "server", {}),
		).toEqual({ next: { roles: { [ROLE]: ["voice"] } } });
		expect(applyServerPatch({}, { roles }, withFlags("voice", "chat"), "server", {})).toMatchObject({
			status: 403,
		});
		expect(applyServerPatch({}, { roles }, webAdmin, "global", {})).toMatchObject({ status: 400 });
	});

	test("a per-role patch keeps the roles it does not name", () => {
		const other = "333333333333333333";
		const current = { roles: { [ROLE]: ["voice"], [other]: ["chat"] } } as StoredLevel;
		// Another manager changed `other` since this page loaded; only ROLE is sent
		expect(applyServerPatch(current, { rolePatch: { [ROLE]: ["voice", "chat"] } }, admin, "server", {})).toEqual({
			next: { roles: { [ROLE]: ["voice", "chat"], [other]: ["chat"] } },
		});
		// An empty list takes the role out; the last one out drops the table
		expect(applyServerPatch(current, { rolePatch: { [ROLE]: [] } }, admin, "server", {})).toEqual({
			next: { roles: { [other]: ["chat"] } },
		});
		expect(
			applyServerPatch({ roles: { [ROLE]: ["voice"] } }, { rolePatch: { [ROLE]: [] } }, admin, "server", {}),
		).toEqual({ next: {} });
		// The same rules as a whole table: only flags you hold, and not both at once
		expect(
			applyServerPatch(current, { rolePatch: { [other]: [] } }, withFlags("roles", "voice"), "server", {}),
		).toMatchObject({ status: 403 });
		expect(applyServerPatch(current, { rolePatch: { [ROLE]: ["nope"] } }, admin, "server", {})).toMatchObject({
			status: 400,
		});
		expect(applyServerPatch(current, { rolePatch: [] as never }, admin, "server", {})).toMatchObject({ status: 400 });
		expect(applyServerPatch(current, { roles: {}, rolePatch: {} }, admin, "server", {})).toMatchObject({
			status: 400,
		});
		expect(applyServerPatch({}, { rolePatch: {} }, webAdmin, "global", {})).toMatchObject({ status: 400 });
	});

	test("a role table is checked, and a role with no flags is dropped", () => {
		expect(parseRoles({ [ROLE]: ["roles", "voice"], "222222222222222222": [] })).toEqual({
			[ROLE]: ["voice", "roles"],
		});
		expect(parseRoles({ [ROLE]: ["admin"] })).toBeNull();
		expect(parseRoles({ "not-an-id": ["voice"] })).toBeNull();
		expect(parseRoles([ROLE])).toBeNull();
	});

	test("a member's flags are those of all their roles together", () => {
		const roles: Record<string, RoleFlag[]> = { a: ["voice"], b: ["chat", "voice"] };
		expect([...flagsFor(["a", "b", "c"], roles)].sort()).toEqual(["chat", "voice"]);
		expect(flagsFor(["c"], roles).size).toBe(0);
	});
});

/**
 * data/guildSetting.json was written before any of this, as
 * `{ guildId: { voiceCommands, autoJoin } }`. It is read as it is: nothing is
 * converted on upgrade, and nothing a server chose is lost.
 */
describe("guildSetting.json from before the rework", () => {
	const dir = mkdtempSync(join(tmpdir(), "amhra-guild-"));
	const file = join(dir, "guildSetting.json");
	afterAll(() => {
		useGuildSettingFile(`${process.cwd()}/data/guildSetting.json`);
		rmSync(dir, { recursive: true, force: true });
	});

	test("old choices are still the server's choices", () => {
		writeFileSync(file, JSON.stringify({ "100": { voiceCommands: true }, "200": { autoJoin: true, voiceCommands: false } }));
		useGuildSettingFile(file);
		expect(serverValue("100", "voiceCommands", {} as never)).toBe(true);
		expect(serverValue("100", "autoJoin", {} as never)).toBe(false);
		expect(serverValue("200", "autoJoin", {} as never)).toBe(true);
		expect(serverValue("200", "voiceCommands", {} as never)).toBe(false);
		// A server that never chose anything acts as it always did
		expect(serverValue("300", "voiceCommands", {} as never)).toBe(false);
		expect(serverValue("300", "mentionCommands", {} as never)).toBe(true);
		// Hearing the bot's name: on by default, MENTION_BY_NAME the default, a server's own choice wins
		expect(serverValue("300", "mentionByName", {} as never)).toBe(true);
		expect(serverValue("300", "mentionByName", { MENTION_BY_NAME: false } as never)).toBe(false);
		expect(resolveServerValue("mentionByName", {}, { mentionByName: true }, { MENTION_BY_NAME: false })).toBe(true);
		expect(resolveServerValue("mentionByName", {}, { mentionByName: false }, {})).toBe(false);
		expect(serverValue("300", "autoLeaveMs", { AUTO_LEAVE: 1234 } as never)).toBe(1234);
		expect(serverLocked("100", "voiceCommands")).toBe(false);
	});

	test("a save keeps the other servers' old entries as they were", () => {
		setGuildSetting("100", { autoJoin: true });
		replaceGuildSetting(GLOBAL_SERVER_ID, { loop: true, locked: ["loop"] });
		const saved = JSON.parse(readFileSync(file, "utf8"));
		expect(saved["200"]).toEqual({ autoJoin: true, voiceCommands: false });
		expect(saved["100"]).toEqual({ voiceCommands: true, autoJoin: true });
		expect(serverValue("200", "loop", {} as never)).toBe(true);
		expect(serverLocked("200", "loop")).toBe(true);
	});

	test("taking every choice back removes the entry", () => {
		replaceGuildSetting("100", {});
		expect(guildSetting("100")).toEqual({});
		expect(JSON.parse(readFileSync(file, "utf8"))["100"]).toBeUndefined();
	});
});

describe("24/7 channels", () => {
	const A = "123456789012345678";
	const B = "223456789012345678";
	const set = (alwaysOnChannel: unknown) =>
		applyServerPatch({}, { values: { alwaysOnChannel } }, admin, "server", {});

	test("takes a list of channel ids, each once, and nothing else", () => {
		expect(set([A, B, A])).toEqual({ next: { alwaysOnChannel: [A, B] } });
		for (const bad of ["general", 123456789012345678, "", "12", ["general"], [1], {}]) {
			expect(set(bad)).toMatchObject({ status: 400 });
		}
	});

	test("one id, as dashboards sent it before, is a list of one", () => {
		expect(parseServerValue("alwaysOnChannel", A)).toEqual([A]);
	});

	test("one channel is stored as a plain id, so an older release still reads it", () => {
		expect(set([A])).toEqual({ next: { alwaysOnChannel: A } as unknown as StoredLevel });
		expect(set(A)).toEqual(set([A]));
	});

	test("as many as the server has bots, each one the person may pick", () => {
		const any = () => true;
		expect(refuseChannels([A, B], [A], 2, any)).toBeNull();
		expect(refuseChannels([A, B], [A], 1, any)).toBe("tooMany");
		expect(refuseChannels([A, B], [A], 2, (id) => id !== B)).toBe("unknown");
	});

	test("a list over the limit, or with a hidden channel, can still be edited", () => {
		const C = "323456789012345678";
		// A helper left: shorter is fine, and so is a swap
		expect(refuseChannels([A, B], [A, B, C], 1, () => false)).toBeNull();
		expect(refuseChannels([A, C], [A, B], 1, () => true)).toBeNull();
		// One already there stays, though this person cannot see it
		expect(refuseChannels([A, B], [A], 2, (id) => id === B)).toBeNull();
	});

	test("one stored before there could be several still works", () => {
		const old = { alwaysOnChannel: A } as unknown as StoredLevel;
		expect(storedValue("alwaysOnChannel", old)).toEqual([A]);
		expect(resolveServerValue("alwaysOnChannel", {}, old)).toEqual([A]);
		expect(resolveServerValue("alwaysOnChannel", {}, {})).toBeUndefined();
	});

	test("is one server's own: never set for every server", () => {
		expect(
			applyServerPatch({}, { values: { alwaysOnChannel: "123456789012345678" } }, webAdmin, "global", {}),
		).toMatchObject({ status: 400 });
		// Turning the mode on for every server is fine
		expect(applyServerPatch({}, { values: { alwaysOn: true } }, webAdmin, "global", {})).toEqual({
			next: { alwaysOn: true },
		});
	});

	test("belongs to the voice chunk", () => {
		expect(SERVER_SETTINGS.alwaysOn.chunk).toBe("voice");
		expect(SERVER_SETTINGS.alwaysOnChannel.chunk).toBe("voice");
		expect(
			applyServerPatch({}, { values: { alwaysOn: true } }, withFlags("playback"), "server", {}),
		).toMatchObject({ status: 403 });
	});
});

test("auto reconnect takes any of its situations, none included, and nothing else", () => {
	expect(parseServerValue("alwaysOnReturn", ["leave", "connection", "leave"])).toEqual(["connection", "leave"]);
	expect(parseServerValue("alwaysOnReturn", [])).toEqual([]);
	for (const bad of ["leave", ["restart"], [1], null]) expect(parseServerValue("alwaysOnReturn", bad)).toBeUndefined();
	expect(resolveServerValue("alwaysOnReturn", {}, {})).toEqual(["connection", "session"]);
	expect(resolveServerValue("alwaysOnReturn", {}, { alwaysOnReturn: [] })).toEqual([]);
});
