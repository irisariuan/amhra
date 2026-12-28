import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { dropRecords, putRecords, type RecordStore, type Row } from "./records";

interface Kept {
	/** Everything in it. Throws while the file is broken. */
	entries(): Record<string, object>;
	/** The file is not there, or cannot be read. */
	lost(): boolean;
	take(entries: Record<string, object>): void;
}

/** Each store made by this module, by name: a store made again takes the place of the old one. */
const stores = new Map<string, Kept>();

/**
 * Choices keyed by id, for what guilds and users pick for themselves, as
 * opposed to `data/setting.json`, which the bot's owner sets for everyone at
 * once.
 *
 * Kept in the database's SavedSetting table (lib/records.ts) and in a JSON
 * file. Reads come from memory, and the file is what the bot starts from when
 * the database is down: voice commands should not stop working, nor a ban or
 * a privacy choice stop counting, because Postgres is.
 */
export function settingStore<T extends object>(defaultFile: string) {
	const name = basename(defaultFile, ".json");
	let loaded: { file: string; entries: Record<string, T> } | null = null;

	function entries(file: string) {
		if (loaded?.file !== file) {
			loaded = {
				file,
				entries: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {},
			};
		}
		return loaded.entries;
	}

	function write(file: string, all: Record<string, T>) {
		// Written aside and renamed, so a crash mid-write cannot leave
		// everyone's choices unreadable.
		writeFileSync(`${file}.tmp`, JSON.stringify(all, null, 4));
		renameSync(`${file}.tmp`, file);
	}

	stores.set(name, {
		entries: () => entries(defaultFile),
		lost() {
			if (loaded?.file === defaultFile) return !existsSync(defaultFile);
			try {
				entries(defaultFile);
				return !existsSync(defaultFile);
			} catch {
				return true;
			}
		},
		take(all) {
			write(defaultFile, all as Record<string, T>);
			loaded = { file: defaultFile, entries: all as Record<string, T> };
		},
	});

	return {
		/** Read and write another file from now on, for tests. */
		use(file: string) {
			defaultFile = file;
			loaded = null;
		},
		/** Every id that has chosen something, with what it chose. */
		all(file = defaultFile): Record<string, Partial<T>> {
			return { ...entries(file) };
		},
		get(id: string, file = defaultFile): Partial<T> {
			return entries(file)[id] ?? {};
		},
		set(id: string, change: Partial<T>, file = defaultFile): Partial<T> {
			const all = entries(file);
			const next = { ...all[id], ...change } as T;
			all[id] = next;
			write(file, all);
			putRecords("savedSetting", [toRow(name, id, next)], true);
			return next;
		},
		/**
		 * Put `value` in place of everything `id` chose, so a choice can be
		 * taken back out, which a merge cannot do. Nothing left removes `id`.
		 */
		replace(id: string, value: Partial<T>, file = defaultFile): Partial<T> {
			const all = entries(file);
			const keeps = Object.keys(value).length > 0;
			if (keeps) all[id] = value as T;
			else delete all[id];
			write(file, all);
			if (keeps) putRecords("savedSetting", [toRow(name, id, value)], true);
			else dropRecords("savedSetting", { id: `${name}:${id}` }, true);
			return value;
		},
	};
}

const toRow = (store: string, key: string, value: object): Row => ({ id: `${store}:${key}`, store, key, value });

function byStore(rows: Row[]) {
	const found = new Map<string, Record<string, object>>();
	for (const { store, key, value } of rows) {
		const all = found.get(store as string) ?? {};
		all[key as string] = value as object;
		found.set(store as string, all);
	}
	return found;
}

/** Every settings store as one kind of record, for lib/records.ts. */
export const settingRecords: RecordStore = {
	table: "savedSetting",
	rows: () =>
		[...stores].flatMap(([name, store]) =>
			// A file broken by hand is left for someone to mend, unless the database has it
			store.lost() ? [] : Object.entries(store.entries()).map(([key, value]) => toRow(name, key, value)),
		),
	lost: (row) => stores.get(row.store as string)?.lost() ?? false,
	restore(rows) {
		for (const [name, all] of byStore(rows)) stores.get(name)?.take(all);
	},
	replace(rows) {
		const saved = byStore(rows);
		for (const [name, store] of stores) {
			const all = saved.get(name) ?? {};
			if (store.lost() ? !Object.keys(all).length : isDeepStrictEqual(store.entries(), all)) continue;
			store.take(all);
		}
	},
	// Kept, to start from while the database is down
	removeFiles() {},
};
