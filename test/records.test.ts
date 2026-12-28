import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guildSetting, setGuildSetting } from "../lib/guildSetting";
import { modLog, pruneModLog, readModLog, useModLogDir } from "../lib/modLog";
import { addLimit, countPlay, flushPlays, limitHit, usePlayLimitFiles } from "../lib/playLimit";
import { forgetPerson } from "../lib/privacy";
import {
	checkRecords,
	filesInUse,
	KEEP_FILES_MS,
	type RecordDb,
	resetRecords,
	type Row,
	putRecords,
	settled,
	startRecords,
	type Table,
	TABLES,
} from "../lib/records";
import { recordStores } from "../lib/recordStores";
import { useSettingDir } from "../lib/settingStore";
import { deleteTicketsOf, openTicket, replyTo, ticket, useTicketFile } from "../lib/tickets";
import { flushUsage, recordUsage, usageOf, useUsageFile } from "../lib/usageHistory";
import { setUserSetting, userSetting } from "../lib/userSetting";
import { flushHistory, guildHistory, listensOf, recordListen, recordSkip, useHistoryFile } from "../lib/voice/listenHistory";

/**
 * Against a database in memory, or a real one made for it when
 * TEST_DATABASE_URL is set (its record tables are emptied):
 *
 *   DATABASE_URL=$TEST_DATABASE_URL bunx prisma db push
 */
const root = mkdtempSync(join(tmpdir(), "amhra-records-"));
let dir = root;
let runs = 0;

const matches = (row: Row, where: Record<string, unknown>) =>
	Object.entries(where).every(([field, wanted]) => {
		const value = row[field];
		if (wanted === null || typeof wanted !== "object") return value === wanted;
		const { in: among, startsWith } = wanted as { in?: unknown[]; startsWith?: string };
		return among ? among.includes(value) : String(value).startsWith(startsWith!);
	});

function memoryDb(): RecordDb {
	let tables: Record<string, Row[]> = Object.fromEntries([...TABLES, "recordsInfo"].map((t) => [t, []]));
	const model = (name: string) => ({
		findMany: async () => structuredClone(tables[name]!),
		deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
			tables[name] = tables[name]!.filter((row) => !matches(row, where));
		},
		createMany: async ({ data }: { data: Row[] }) => {
			for (const row of data) {
				if (row.at === "never") throw Object.assign(new Error("Invalid value"), { name: "PrismaClientValidationError" });
				if (tables[name]!.some((old) => old.id === row.id)) throw new Error(`twice in ${name}: ${row.id}`);
				tables[name]!.push(structuredClone(row));
			}
		},
		findUnique: async ({ where }: { where: { id: string } }) => tables[name]!.find((row) => row.id === where.id) ?? null,
		create: async ({ data }: { data: Row }) => {
			const row = { since: new Date(), finishedAt: null, ...data };
			tables[name]!.push(row);
			return row;
		},
		update: async ({ where, data }: { where: { id: string }; data: object }) => {
			Object.assign(tables[name]!.find((row) => row.id === where.id)!, data);
		},
	});
	const models = Object.fromEntries(Object.keys(tables).map((name) => [name, model(name)]));
	return {
		...models,
		async $transaction(work: (tx: unknown) => Promise<unknown>) {
			const before = structuredClone(tables);
			try {
				return await work(models);
			} catch (error) {
				tables = before;
				throw error;
			}
		},
	} as unknown as RecordDb;
}

const real = process.env.TEST_DATABASE_URL;
let prisma: (RecordDb & { $disconnect(): Promise<void> }) | null = null;
if (real) {
	const { PrismaPg } = await import("@prisma/adapter-pg");
	const { PrismaClient } = await import("@prisma/client");
	prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: real }) }) as unknown as typeof prisma;
}

let db: RecordDb;
let down = false;
/** Reads work, writes do not: no space, or no right to write. */
let full = false;

/** The database, which can be made to stop answering. */
const reached = () =>
	new Proxy(db, {
		get(target, name) {
			if (down) throw new Error("the database is down");
			const value = (target as never)[name];
			if (full && name === "$transaction") return () => Promise.reject(new Error("No space left on device"));
			if (full && typeof value === "object") {
				const refuse = () => Promise.reject(new Error("No space left on device"));
				return { ...(value as object), findMany: () => (target as RecordDb)[name as Table].findMany(), findUnique: (a: never) => target.recordsInfo.findUnique(a), deleteMany: refuse, createMany: refuse, update: refuse };
			}
			return typeof value === "function" ? (value as () => void).bind(target) : value;
		},
	});

/** Forget what is in memory and read `dir` again, as a start of the bot does. */
async function boot() {
	flushHistory();
	flushUsage();
	flushPlays();
	await resetRecords(dir);
	useTicketFile(join(dir, "tickets.json"));
	useUsageFile(join(dir, "usageHistory.json"));
	useHistoryFile(join(dir, "listenHistory.json"));
	useModLogDir(join(dir, "modLog"));
	usePlayLimitFiles(join(dir, "playLimits.json"), join(dir, "playLimitLog.json"));
	// Every store, as other tests leave theirs in folders since deleted
	useSettingDir(dir);
}
const start = () => startRecords(reached(), recordStores, 1000);
const rows = async (table: Table) => (await db[table].findMany()) as Row[];

const owner = { accountId: "acc", displayName: "Ann", discordId: "u1", discordName: "ann" };
const input = { category: "bug", subject: "s", body: "b" } as const;
const track = (id: string) => ({ url: `https://youtu.be/${id}`, title: `T\0 ${id}`, channel: "C", durationSec: 100 });
const G = "1000001";
const place = { guildId: G, channelId: null };
const song = { videoId: "aaaaaaaaaaa", title: "A", channel: "C" };

/** Some of everything. */
function use() {
	const made = openTicket(owner, input);
	if (typeof made === "string") throw new Error(made);
	recordListen(G, ["u1", "u2"], track("aaaaaaaaaaa"));
	recordUsage("u1", { kind: "slash", name: "play", guildId: G });
	modLog(G, "blocked", { userId: "u1", by: "Ann", until: null });
	setUserSetting("u1", { spokenAnswers: false, privacy: { wakeClips: false } });
	setGuildSetting(G, { autoJoin: true });
	addLimit(G, { kind: "video", value: "aaaaaaaaaaa", max: 1, periodMs: 3_600_000, countIn: "server" } as never, { by: "Ann" });
	countPlay(place, song as never, () => {});
	return made.id;
}

/** Two weeks on: the files are left. */
async function leave() {
	await checkRecords(Date.now() + KEEP_FILES_MS + 60_000);
	expect(filesInUse()).toBe(false);
}

beforeEach(async () => {
	down = full = false;
	if (prisma) {
		db = prisma;
		for (const table of TABLES) await db[table].deleteMany({ where: {} });
		await (db.recordsInfo as unknown as { deleteMany(a: object): Promise<void> }).deleteMany({ where: {} });
	} else db = memoryDb();
	dir = join(root, String(runs++));
	mkdirSync(dir);
	await boot();
});
afterAll(async () => {
	await resetRecords(root);
	await prisma?.$disconnect();
	rmSync(root, { recursive: true, force: true });
});

describe("while the files are kept", () => {
	test("what was in the files is copied, once", async () => {
		use();
		await boot();
		await start();
		await settled();
		const count = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await rows(t)).length])));
		const copied = { helpTicket: 1, modLogEntry: 1, commandUse: 1, listen: 3, playCount: 1, savedSetting: 3 };
		expect(await count()).toEqual(copied);
		await boot();
		await start();
		await settled();
		expect(await count()).toEqual(copied);
		expect(existsSync(join(dir, "tickets.json"))).toBe(true);
	});

	test("changes made later follow, to both", async () => {
		await start();
		await settled();
		const id = use();
		replyTo(id, { from: "staff", accountId: "admin", authorName: "Sam", body: "done" });
		recordSkip(G);
		await settled();
		expect((await rows("helpTicket"))[0]).toMatchObject({ status: "answered" });
		expect((await rows("listen")).every((row) => row.skipped === true)).toBe(true);
		expect(readFileSync(join(dir, "tickets.json"), "utf8")).toContain("answered");
	});

	test("an older version's changes to the files win at the next start", async () => {
		await start();
		await settled();
		const id = use();
		await settled();
		// It knows nothing of the database, so it changes the files alone
		await boot();
		deleteTicketsOf("acc");
		expect(ticket(id)).toBeNull();
		await boot();
		await start();
		await settled();
		expect(await rows("helpTicket")).toEqual([]);
	});

	test("a file that cannot be read is put aside and filled from the database", async () => {
		await start();
		await settled();
		const id = use();
		await settled();
		await boot();
		for (const name of ["tickets.json", `modLog/${G}.json`, "userSetting.json"]) writeFileSync(join(dir, name), "{ half");
		await start();
		await settled();
		expect(ticket(id)).toMatchObject({ subject: "s" });
		expect(readModLog(G)).toHaveLength(1);
		expect(userSetting("u1").spokenAnswers).toBe(false);
		expect(await rows("helpTicket")).toHaveLength(1);
		expect(readFileSync(join(dir, "tickets.json.damaged"), "utf8")).toBe("{ half");
	});

	test("a lost settings file is filled from the database, also when something was set first", async () => {
		await start();
		await settled();
		setUserSetting("u1", { spokenAnswers: false });
		setUserSetting("u2", { spokenAnswers: false });
		await settled();
		await boot();
		rmSync(join(dir, "userSetting.json"));
		setUserSetting("u2", { spokenAnswers: true });
		await start();
		await settled();
		expect(userSetting("u1").spokenAnswers).toBe(false);
		expect(userSetting("u2").spokenAnswers).toBe(true);
		expect((await rows("savedSetting")).length).toBe(2);
	});

	test("an entry with no real time does not stop the rest", async () => {
		writeFileSync(join(dir, "listenHistory.json"), JSON.stringify({ guilds: { [G]: [{ id: "x", at: null }, { id: "y", title: "Y", channel: "C", at: "?" }] }, users: {} }));
		await boot();
		setUserSetting("u1", { spokenAnswers: false });
		await start();
		await settled();
		expect((await rows("listen")).length).toBe(2);
		expect((await rows("savedSetting")).length).toBe(1);
	});

	test("deleting someone reaches the database after it was down", async () => {
		await start();
		await settled();
		use();
		await settled();
		down = true;
		forgetPerson("u1");
		await settled();
		down = false;
		await checkRecords();
		expect((await rows("listen")).map((row) => row.userId).sort()).toEqual([null, "u2"].sort());
		expect(await rows("commandUse")).toEqual([]);
		expect(await rows("modLogEntry")).toEqual([]);
		// What they turned off stays off
		expect((await rows("savedSetting")).find((row) => row.key === "u1")?.value).toEqual({ privacy: { wakeClips: false } });
	});

	test("another bot folder leaves the records alone", async () => {
		await start();
		await settled();
		use();
		await settled();
		const before = await rows("listen");
		dir = join(root, String(runs++));
		mkdirSync(dir);
		await boot();
		recordListen(G, ["u9"], track("bbbbbbbbbbb"));
		await start();
		await settled();
		expect(await rows("listen")).toEqual(before);
		expect(listensOf("u9")).toHaveLength(1);
		expect(filesInUse()).toBe(true);
	});

	test("they are not left before two weeks", async () => {
		await start();
		await checkRecords(Date.now() + KEEP_FILES_MS - 60_000);
		expect(filesInUse()).toBe(true);
	});
});

describe("once the files are left", () => {
	test("only the settings' files stay, and a restart reads the rest back", async () => {
		await start();
		const id = use();
		recordUsage("u1", { kind: "voice", name: "skip" }, 5);
		await leave();
		for (const name of ["tickets.json", "usageHistory.json", "listenHistory.json", "playLimitLog.json", "modLog"]) {
			expect(existsSync(join(dir, name))).toBe(false);
		}
		expect(existsSync(join(dir, "userSetting.json"))).toBe(true);
		await boot();
		expect(ticket(id)).toBeNull();
		await start();
		expect(ticket(id)).toMatchObject({ subject: "s", messages: [{ body: "b" }], closedAt: null });
		expect(guildHistory(G)).toMatchObject([{ id: "aaaaaaaaaaa", channel: "C" }]);
		expect(usageOf("u1")).toMatchObject([{ name: "play", guildId: G }]);
		expect(readModLog(G)).toMatchObject([{ kind: "blocked", userId: "u1", until: null }]);
		expect(limitHit(place, song as never)).not.toBeNull();
		expect(guildSetting(G).autoJoin).toBe(true);
		flushUsage();
		expect(existsSync(join(dir, "usageHistory.json"))).toBe(false);
	});

	test("changes made while the database is down outlast a restart", async () => {
		await start();
		const id = use();
		await leave();
		down = true;
		replyTo(id, { from: "staff", accountId: "admin", authorName: null, body: "yes" });
		setUserSetting("u3", { privacy: { listenHistory: false } });
		forgetPerson("u2");
		await settled();
		await boot();
		await start();
		// Settings and refusals count from the file, though nothing answers
		expect(userSetting("u3").privacy?.listenHistory).toBe(false);
		expect(userSetting("u1").spokenAnswers).toBe(false);
		recordListen(G, ["u4"], track("ccccccccccc"));
		down = false;
		await checkRecords();
		expect(ticket(id)?.messages).toHaveLength(2);
		expect(listensOf("u2")).toEqual([]);
		expect(listensOf("u4")).toHaveLength(1);
		expect(guildHistory(G)).toHaveLength(2);
		expect((await rows("listen")).some((row) => row.userId === "u2")).toBe(false);
		expect((await rows("savedSetting")).some((row) => row.key === "u3")).toBe(true);
		expect(existsSync(join(dir, "recordsUnsaved.json"))).toBe(false);
	});

	test("a new, empty database is filled from the settings' files, not the other way round", async () => {
		await start();
		use();
		await leave();
		for (const table of TABLES) await db[table].deleteMany({ where: {} });
		await (db.recordsInfo as unknown as { deleteMany(a: object): Promise<void> }).deleteMany({ where: { id: "records" } });
		await boot();
		await start();
		await settled();
		expect(userSetting("u1").privacy?.wakeClips).toBe(false);
		expect((await rows("savedSetting")).length).toBe(3);
		expect(filesInUse()).toBe(true);
	});

	test("a full database gets every change once it has room, and a restart between keeps them", async () => {
		await start();
		use();
		await leave();
		full = true;
		setUserSetting("u7", { privacy: { listenHistory: false } });
		forgetPerson("u2");
		for (let i = 0; i < 8; i++) await checkRecords();
		await boot();
		await start();
		expect(userSetting("u7").privacy?.listenHistory).toBe(false);
		full = false;
		await checkRecords();
		expect((await rows("savedSetting")).some((row) => row.key === "u7")).toBe(true);
		expect((await rows("listen")).some((row) => row.userId === "u2")).toBe(false);
		await boot();
		await start();
		expect(userSetting("u7").privacy?.listenHistory).toBe(false);
	});

	test("a row it can never take holds nothing up, is kept, and still goes when its person is forgotten", async () => {
		await start();
		use();
		await leave();
		const row = { id: "u1:bad", userId: "u1", at: "never", kind: "slash", name: "x", guildId: null };
		putRecords("commandUse", [row, { ...row, id: "u1:good", at: new Date().toISOString() }]);
		await settled();
		expect((await rows("commandUse")).map((r) => r.id)).toContain("u1:good");
		expect(readFileSync(join(dir, "recordsRefused.json"), "utf8")).toContain("u1:bad");
		await boot();
		await start();
		expect(usageOf("u1", 1).length).toBeGreaterThan(0);
		expect(existsSync(join(dir, "recordsRefused.json"))).toBe(true);
		forgetPerson("u1");
		await checkRecords();
		expect(existsSync(join(dir, "recordsRefused.json"))).toBe(false);
	});

	test("a row refused after its person was forgotten goes too", async () => {
		await start();
		await leave();
		putRecords("commandUse", [{ id: "u1:bad", userId: "u1", at: "never", kind: "slash", name: "x", guildId: null }]);
		// Not refused yet: the row is still on its way
		forgetPerson("u1");
		await settled();
		expect(existsSync(join(dir, "recordsRefused.json"))).toBe(false);
	});

	test("an old copy of data/ put back does not undo what came after it", async () => {
		await start();
		use();
		await settled();
		flushHistory();
		flushUsage();
		flushPlays();
		const old = `${dir}-old`;
		cpSync(dir, old, { recursive: true });
		await leave();
		recordListen(G, ["u5"], track("ddddddddddd"));
		openTicket({ ...owner, accountId: "later" }, input);
		setUserSetting("u5", { spokenAnswers: false });
		await settled();
		const before = { listens: (await rows("listen")).length, tickets: (await rows("helpTicket")).length };
		dir = old;
		await boot();
		await start();
		await settled();
		expect({ listens: (await rows("listen")).length, tickets: (await rows("helpTicket")).length }).toEqual(before);
		expect(listensOf("u5")).toHaveLength(1);
		expect(userSetting("u5").spokenAnswers).toBe(false);
		expect(filesInUse()).toBe(false);
		expect(existsSync(join(dir, "tickets.json"))).toBe(false);
		expect(existsSync(join(dir, "tickets.json.old"))).toBe(true);
		expect(existsSync(join(dir, "userSetting.json"))).toBe(true);
		await checkRecords(Date.now() + 8 * 24 * 60 * 60 * 1000);
		for (const name of ["tickets.json.old", "modLog.old", "userSetting.json.old"]) expect(existsSync(join(dir, name))).toBe(false);
	});

	test("moderation entries go after 30 days, in a quiet server too", async () => {
		await start();
		use();
		await leave();
		pruneModLog(Date.now() + 31 * 24 * 60 * 60 * 1000);
		await settled();
		expect(await rows("modLogEntry")).toEqual([]);
	});
});
