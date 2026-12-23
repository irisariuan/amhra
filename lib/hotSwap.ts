import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";

/**
 * Putting new code in the place of modules the bot has already loaded.
 *
 * Compiled code reaches another module's function through that module's
 * exports object each time it calls it (`(0, lyrics_1.findLyrics)(...)`), and
 * keeps the same object for good. So the new code of a module is run with the
 * old module's own exports object to fill: from the next call on, everyone
 * who uses the module runs the new version, without being loaded again.
 *
 * Which modules this is right for is decided beforehand, when a release is
 * built (scripts/deploy/hotPlan.ts): only ones that are functions and fixed
 * values, with nothing in memory to lose.
 *
 * It all happens in one go, with no `await`, so nothing else ever runs while
 * half the modules are new. If one of them throws, all are put back.
 */
export interface Swap {
	/** Where the compiled code the bot runs is: its `dist`. */
	live: string;
	/** Where the new code is read from; the same as `live` once it is in place. */
	from: string;
	/** Modules to replace, as paths in dist, in the order to run them. */
	replace: string[];
	/** Modules `from` has and the bot does not. */
	add: string[];
	/** Last thing to do with the new code in place. If it throws, all is put back. */
	then?: () => void;
	/** Put everything back afterwards: a try, to know whether it would work. */
	tryOnly?: boolean;
}

type Exports = Record<string, unknown>;

/** Runs a module's code, with `exports` to fill. Returns an error's lines as in the file. */
function run(path: string, code: string, exports: Exports, require: NodeJS.Require) {
	// What tsc writes to pass on another module's exports cannot be defined
	// twice. Those already there still read the other module as it is now.
	const define = (target: object, name: PropertyKey, descriptor: PropertyDescriptor) =>
		target === exports && Object.getOwnPropertyDescriptor(exports, name)?.configurable === false
			? target
			: Object.defineProperty(target, name, descriptor);
	const body = code.replaceAll("Object.defineProperty(exports, ", "__define(exports, ");
	const module = { exports };
	new Function("exports", "require", "module", "__filename", "__dirname", "__define", `${body}\n//# sourceURL=${path}`)(
		exports, require, module, path, dirname(path), define,
	);
	if (module.exports !== exports) throw new Error(`${path} replaces its exports object`);
}

/** Notes what an exports object holds. Returns what puts it back. */
function remember(exports: Exports): () => void {
	const before = Object.getOwnPropertyDescriptors(exports);
	return () => {
		// (A name passed on from another module cannot be deleted; it says nothing once that one is back.)
		for (const name of Object.keys(exports)) {
			if (!(name in before) && Object.getOwnPropertyDescriptor(exports, name)?.configurable) delete exports[name];
		}
		for (const [name, descriptor] of Object.entries(before)) {
			if (descriptor.configurable) Object.defineProperty(exports, name, descriptor);
		}
	};
}

/** Replaces the modules. Returns those replaced; one the bot never loaded needs nothing. */
export function swapModules({ live, from, replace, add, then, tryOnly }: Swap): string[] {
	const cache = require.cache;
	const adding = new Set(add.map((path) => resolve(live, path)));
	const added = new Map<string, Exports>();
	const undo: (() => void)[] = [];
	const replaced: string[] = [];

	/** `require` as the module at `path` has it, which also finds modules not on the disk yet. */
	const requireAt = (path: string): NodeJS.Require => {
		const real = createRequire(path);
		const find = (id: string) => {
			if (!id.startsWith(".")) return null;
			const target = resolve(dirname(path), id);
			return [target, `${target}.js`, join(target, "index.js")].find((file) => adding.has(file)) ?? null;
		};
		return Object.assign(
			(id: string) => {
				const file = find(id);
				return file && !existsSync(file) ? load(file) : real(id);
			},
			{ resolve: real.resolve, cache: real.cache, main: real.main, extensions: real.extensions },
		) as NodeJS.Require;
	};
	const codeOf = (path: string) => readFileSync(join(from, relative(live, path)), "utf8");
	/** A new module, for a try before its file is in place. */
	const load = (path: string): Exports => {
		const before = added.get(path);
		if (before) return before;
		const exports: Exports = {};
		added.set(path, exports);
		run(path, codeOf(path), exports, requireAt(path));
		return exports;
	};

	const putBack = () => {
		for (const back of undo.reverse()) back();
	};
	try {
		for (const name of replace) {
			const path = resolve(live, name);
			if (!path.startsWith(resolve(live) + sep)) throw new Error(`${name} is outside ${live}`);
			const exports = cache[path]?.exports as Exports | undefined;
			if (!exports) continue;
			const code = codeOf(path);
			undo.push(remember(exports));
			for (const key of Object.keys(exports)) {
				if (Object.getOwnPropertyDescriptor(exports, key)?.configurable) delete exports[key];
			}
			run(path, code, exports, requireAt(path));
			replaced.push(name);
		}
		// In a try, a new module nothing uses yet is run too, to see that it can be.
		if (tryOnly) for (const path of adding) if (!existsSync(path)) load(path);
		then?.();
	} catch (error) {
		putBack();
		throw error;
	}
	if (tryOnly) putBack();
	return replaced;
}
