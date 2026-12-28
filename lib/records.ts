import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { logger } from "./log/logger";

const log = logger("data");

/**
 * Keeps what the bot remembers in the database: the records that grow (help
 * tickets, moderation logs, command use, listens, play counts) and the
 * settings and rules of lib/settingStore.ts. docs/RECORDS.md.
 *
 * The modules that own them keep a working copy in memory and answer from it,
 * so playback never waits on the database. They tell this one of each change.
 *
 * Two stages:
 *  - "files": the files in data/ are what counts, and the database is a copy
 *    brought level with them at each start. Going back to an older version of
 *    the bot loses nothing. Lasts until the copy is KEEP_FILES_MS old and
 *    matches, then the files are deleted. (The settings' files stay, as a
 *    copy to start from while the database is down.)
 *  - "database": the database is what counts. A change it has not taken yet
 *    waits in data/recordsUnsaved.json, so a restart does not lose it.
 */

export const TABLES = ["helpTicket", "modLogEntry", "commandUse", "listen", "playCount", "savedSetting"] as const;
export type Table = (typeof TABLES)[number];
/** A row as the database takes it, with its times as ISO strings. */
export type Row = { id: string } & Record<string, unknown>;
export type Where = Record<string, unknown>;
type Change = { table: Table; put: Row[] } | { table: Table; drop: Where };

/** What a module that owns records gives this one. */
export interface RecordStore {
	table: Table;
	/** Everything in its working copy. */
	rows(): Row[];
	/** Whether this row's file was lost or unreadable, so it is only in the database. */
	lost(row: Row): boolean;
	/** Take these back: the rows `lost` picked. Called once the lost ones are known. */
	restore(rows: Row[]): void;
	/** Make these the working copy. */
	replace(rows: Row[]): void;
	removeFiles(): void;
}

interface Model {
	findMany(args?: object): Promise<Record<string, unknown>[]>;
	deleteMany(args: { where: Where }): Promise<unknown>;
	createMany(args: { data: Row[] }): Promise<unknown>;
}
type Info = { owner: string; since: Date; finishedAt: Date | null };
type Models = Record<Table, Model> & {
	recordsInfo: {
		findUnique(args: { where: { id: string } }): Promise<Info | null>;
		create(args: { data: { id: string; owner: string } }): Promise<Info>;
		update(args: { where: { id: string }; data: { finishedAt: Date } }): Promise<unknown>;
	};
};
/** The parts of Prisma used here. */
export type RecordDb = Models & {
	$transaction<T>(work: (tx: Models) => Promise<T>, options?: object): Promise<T>;
};

/** How long the files are kept beside the database. */
export const KEEP_FILES_MS = 14 * 24 * 60 * 60 * 1000;
/** How long a file that could not be read is kept, for someone to mend. */
const KEEP_DAMAGED_MS = 7 * 24 * 60 * 60 * 1000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 5 * 60 * 1000;
/** Tries of a change the database refuses while it answers other things. */
const MAX_TRIES = 5;
const CHUNK = 1000;
const INFO = { id: "records" };

let dataDir = join(process.cwd(), "data");
const stateFile = () => join(dataDir, "recordsInDatabase.json");
const unsavedFile = () => join(dataDir, "recordsUnsaved.json");

/** `owner`: this folder's id in the database. `finished`: when the files went. */
let state: { owner: string; finished?: string } | null = null;
let db: RecordDb | null = null;
let stores: RecordStore[] = [];
let queue: Change[] = [];
/** Another folder owns the database's records: this one keeps to its files. */
let apart = false;
/** The database is level with the working copy, but for `queue`. */
let level = false;
let tries = 0;
let warned = false;
let retry: ReturnType<typeof setTimeout> | null = null;
let checks: ReturnType<typeof setInterval> | null = null;
/** Work on the database, one thing at a time. */
let working: Promise<unknown> = Promise.resolve();
let turn = 0;

function writeAside(file: string, value: unknown) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(`${file}.tmp`, JSON.stringify(value));
	renameSync(`${file}.tmp`, file);
}

function readState() {
	if (!state) {
		try {
			state = existsSync(stateFile()) ? JSON.parse(readFileSync(stateFile(), "utf8")) : { owner: "" };
		} catch (error) {
			log.error(`${stateFile()} could not be read, so the records in the database cannot be claimed. docs/RECORDS.md`, { error });
			renameSync(stateFile(), `${stateFile()}.damaged`);
			state = { owner: "" };
		}
	}
	return state!;
}

/** Whether the files in data/ are still written and read. */
export const filesInUse = () => !readState().finished;

/**
 * Read a record file. `lost` when it is not there or cannot be read; one that
 * cannot be is put aside as `<file>.damaged`, never written over.
 */
export function readRecordFile<T>(file: string): { value: T | null; lost: boolean } {
	if (!filesInUse()) return { value: null, lost: false };
	if (!existsSync(file)) return { value: null, lost: true };
	try {
		return { value: JSON.parse(readFileSync(file, "utf8")) as T, lost: false };
	} catch (error) {
		log.error(`${file} could not be read; it is kept as ${file}.damaged for a week`, { error });
		renameSync(file, `${file}.damaged`);
		return { value: null, lost: true };
	}
}

/** Write a record file, while they are in use. */
export function writeRecordFile(file: string, value: unknown) {
	if (filesInUse()) writeAside(file, value);
}

export const iso = (at: number) => new Date(at).toISOString();
export const ms = (at: unknown) => new Date(at as string).getTime();

/** Text as PostgreSQL takes it: it refuses a zero byte and half a character pair. */
function clean<T>(value: T): T {
	if (typeof value === "string") return value.replaceAll("\0", "").toWellFormed() as T;
	if (Array.isArray(value)) return value.map(clean) as T;
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).flatMap(([k, v]) => (v === undefined ? [] : [[k, clean(v)]]))) as T;
	}
	return value;
}

const fromDb = (row: Record<string, unknown>) =>
	Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])) as Row;

function add(change: Change, sure: boolean) {
	if (apart || (!db && filesInUse())) return;
	// Until level, bringing them level takes in every row there is. A drop still
	// counts: it must also reach rows that a lost file no longer shows.
	if (filesInUse() && !level && "put" in change) return;
	queue.push(change);
	if (sure && !filesInUse()) keepUnsaved();
	void work();
}

/** Rows that are new or changed. `sure`: on the disk before this returns, if the database has not got it. */
export function putRecords(table: Table, rows: Row[], sure = false) {
	if (rows.length) add({ table, put: rows.map(clean) }, sure);
}

/** Rows to delete. */
export function dropRecords(table: Table, where: Where, sure = false) {
	add({ table, drop: where }, sure);
}

/** What went wrong, without the row Prisma quotes: a ticket's text has no place in the log. */
function reason(error: unknown) {
	const { code, name, message = "" } = error as Error & { code?: string };
	const last = message.trim().split("\n").at(-1) ?? "";
	return [code ?? name, last.slice(0, 200)].filter(Boolean).join(": ");
}

function keepUnsaved() {
	try {
		if (queue.length) writeAside(unsavedFile(), queue);
		else rmSync(unsavedFile(), { force: true });
	} catch (error) {
		log.error("Could not keep the changes the database has not taken yet", { error });
	}
}

async function put(to: Models, table: Table, rows: Row[]) {
	for (let i = 0; i < rows.length; i += CHUNK) {
		const part = rows.slice(i, i + CHUNK);
		await to[table].deleteMany({ where: { id: { in: part.map((row) => row.id) } } });
		await to[table].createMany({ data: part });
	}
}

async function drain(to: RecordDb): Promise<void> {
	while (queue.length) {
		const change = queue[0]!;
		try {
			if ("drop" in change) await to[change.table].deleteMany({ where: change.drop });
			else await to.$transaction((tx) => put(tx, change.table, change.put));
		} catch (error) {
			if (++tries < MAX_TRIES) throw error;
			// Down, or is it this one change it will never take?
			await to.recordsInfo.findUnique({ where: INFO });
			log.error(`The database keeps refusing a change to ${change.table}; going on without it (${reason(error)})`);
		}
		tries = 0;
		queue.shift();
	}
	if (!filesInUse() && existsSync(unsavedFile())) keepUnsaved();
}

async function readTables(from: Models) {
	const tables = new Map<Table, Row[]>();
	for (const { table } of stores) tables.set(table, (await from[table].findMany()).map(fromDb));
	return tables;
}

function rowsOf(store: RecordStore) {
	return new Map(store.rows().map((row) => [row.id, clean(row)]));
}

function difference(store: RecordStore, saved: Row[]) {
	const want = rowsOf(store);
	const drop: string[] = [];
	for (const row of saved) {
		const mine = want.get(row.id);
		if (!mine) drop.push(row.id);
		else if (isDeepStrictEqual(mine, row)) want.delete(row.id);
	}
	return { put: [...want.values()], drop };
}

/** Whether these records are this folder's, claiming them if they are nobody's. */
async function mine(to: RecordDb): Promise<Info | null> {
	const own = readState();
	if (!own.owner) {
		own.owner = randomUUID();
		writeAside(stateFile(), own);
	}
	let info = await to.recordsInfo.findUnique({ where: INFO });
	if (!info) {
		if (own.finished) {
			// A new, empty database: fill it from here rather than empty the settings from it
			log.warn("The database has lost its records; filling it from what this folder has");
			state = { owner: own.owner };
			writeAside(stateFile(), state);
		}
		info = await to.recordsInfo.create({ data: { ...INFO, owner: own.owner } });
	}
	return info.owner === own.owner ? info : null;
}

/** Make the database hold what the files do. */
async function bringLevel(to: RecordDb) {
	let tables: Map<Table, Row[]>;
	do {
		await drain(to);
		tables = await readTables(to);
		// Someone's rows deleted meanwhile must not be taken back below
	} while (queue.length);
	for (const store of stores) store.restore(tables.get(store.table)!.filter(store.lost));
	const changes = stores.map((store) => ({ table: store.table, ...difference(store, tables.get(store.table)!) }));
	// From here on, changes are queued behind these
	level = true;
	try {
		await to.$transaction(
			async (tx) => {
				for (const { table, put: rows, drop } of changes) {
					for (let i = 0; i < drop.length; i += CHUNK) {
						await tx[table].deleteMany({ where: { id: { in: drop.slice(i, i + CHUNK) } } });
					}
					await put(tx, table, rows);
				}
			},
			{ maxWait: 10_000, timeout: 5 * 60 * 1000 },
		);
	} catch (error) {
		level = false;
		throw error;
	}
	const count = changes.reduce((n, change) => n + change.put.length + change.drop.length, 0);
	if (count) log.info(`Copied ${count} record changes from data/ to the database`);
}

/** Leave the files, once the database has held the same as they do for long enough. */
async function leaveFiles(to: RecordDb, since: Date, now: number) {
	if (now - since.getTime() < KEEP_FILES_MS) return;
	const tables = await readTables(to);
	if (queue.length) return; // Something came in meanwhile; the next check tries again
	const different = stores.filter((store) => {
		const { put: rows, drop } = difference(store, tables.get(store.table)!);
		return rows.length || drop.length;
	});
	if (different.length) {
		log.warn(`Keeping the files in data/: ${different.map((s) => s.table).join(", ")} differ in the database`);
		level = false;
		return;
	}
	const finished = { ...readState(), finished: iso(now) };
	writeAside(stateFile(), finished);
	state = finished;
	removeFiles();
	log.info("Records are now kept in the database only; their old files in data/ are deleted");
	await to.recordsInfo.update({ where: INFO, data: { finishedAt: new Date(now) } }).catch(() => {});
}

function removeFiles() {
	for (const store of stores) {
		try {
			store.removeFiles();
		} catch (error) {
			log.error(`Could not delete the old files of ${store.table}`, { error });
		}
	}
}

/** Read the working copy from the database, with nothing left to write to it. */
async function readAll(to: RecordDb) {
	// The bot may have stopped between leaving the files and deleting them
	removeFiles();
	for (;;) {
		await drain(to);
		const tables = await readTables(to);
		if (queue.length) continue;
		for (const store of stores) store.replace(tables.get(store.table)!);
		level = true;
		return;
	}
}

async function step(now: number, check: boolean) {
	const to = db!;
	if (!level) {
		const info = await mine(to);
		if (!info) {
			log.error("The records in the database belong to another bot folder, so this one keeps its own in data/. docs/RECORDS.md");
			// Not tried again until the next start
			apart = true;
			db = null;
			queue = [];
			state = { owner: readState().owner };
			writeAside(stateFile(), state);
			return;
		}
		await (filesInUse() ? bringLevel(to) : readAll(to));
	}
	await drain(to);
	if (check && filesInUse()) {
		const info = await mine(to);
		if (info) await leaveFiles(to, info.since, now);
	}
}

function work(now = Date.now(), check = false): Promise<void> {
	const at = turn;
	const next = working.then(async () => {
		if (!db || at !== turn) return;
		// A failed try is waiting: do not press a database that is down
		if (retry && !check) return;
		try {
			await step(now, check);
			if (warned) log.info("The database takes records again");
			if (retry) clearTimeout(retry);
			retry = null;
			warned = false;
			tries = 0;
			failures = 0;
		} catch (error) {
			if (at !== turn) return;
			failed(error);
		}
	});
	working = next;
	return next;
}

let failures = 0;

function failed(error: unknown) {
	if (filesInUse()) {
		// The files have it all; the next try compares again
		level = false;
		queue = queue.filter((change) => "drop" in change);
	} else keepUnsaved();
	if (!warned) {
		const noTables = (error as { code?: string })?.code === "P2021";
		if (noTables) log.warn("The database has no tables for records yet: run `bunx prisma db push`. Until then they stay in data/");
		else log.warn(`The database does not take records; trying again until it does (${reason(error)})`);
	}
	warned = true;
	if (retry) clearTimeout(retry);
	retry = setTimeout(() => {
		retry = null;
		void work();
	}, Math.min(RETRY_MIN_MS * 2 ** failures++, RETRY_MAX_MS));
	retry.unref?.();
}

function sweepDamaged(now: number) {
	for (const dir of [dataDir, join(dataDir, "modLog")]) {
		if (!existsSync(dir)) continue;
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".damaged")) continue;
			// Renaming keeps the time it was written, but changes this one
			if (now - statSync(join(dir, name)).ctimeMs > KEEP_DAMAGED_MS) rmSync(join(dir, name), { force: true });
		}
	}
}

/** Compare, and leave the files when it is time. Run every six hours. */
export function checkRecords(now = Date.now()): Promise<void> {
	try {
		sweepDamaged(now);
	} catch (error) {
		log.warn("Could not delete old damaged files", { error });
	}
	return work(now, true);
}

/**
 * Start keeping records in the database. Resolves once the working copy is
 * read, when the database is all there is, or after `patienceMs` if it does
 * not answer: the bot plays without what it remembers until it does.
 */
export async function startRecords(to: RecordDb, from: RecordStore[], patienceMs = 5_000) {
	db = to;
	stores = from;
	level = false;
	if (!filesInUse()) {
		if (existsSync(unsavedFile())) {
			try {
				queue = [...(JSON.parse(readFileSync(unsavedFile(), "utf8")) as Change[]), ...queue];
			} catch (error) {
				log.error("Changes kept from the last run could not be read", { error });
			}
		}
	}
	const first = checkRecords();
	checks ??= setInterval(() => void checkRecords(), CHECK_EVERY_MS);
	checks.unref?.();
	if (filesInUse()) return;
	await Promise.race([first, new Promise((resolve) => setTimeout(resolve, patienceMs).unref?.())]);
}

/** Wait for what is queued now, for tests. */
export const settled = () => work();

/** Start over with another data folder, for tests. */
export async function resetRecords(dir: string) {
	turn++;
	if (retry) clearTimeout(retry);
	if (checks) clearInterval(checks);
	await working;
	retry = checks = null;
	dataDir = dir;
	db = state = null;
	stores = [];
	queue = [];
	level = warned = apart = false;
	tries = failures = 0;
}

// What the database has not taken yet is read again at the next start
process.on("exit", () => {
	if (db && !filesInUse() && queue.length) keepUnsaved();
});
