import ts from "typescript";
import { dirname, join, normalize } from "node:path/posix";
import { type Declaration, Scopes, declarationOf, functionAround, isFunction } from "./moduleScopes";

/**
 * What one compiled module does that decides whether a new version of it can
 * take the old one's place in the running bot (hotPlan.ts). Read from the
 * JavaScript tsc wrote, never by running it.
 *
 * Replacing a module runs its new code and puts the new functions where the
 * old ones were (lib/hotSwap.ts). That is only right for a module that is
 * nothing but functions and fixed values. Anything here that is not known to
 * be harmless counts against the module: the price of being wrong that way is
 * a restart, as before; the price of the other is a bot in a broken state.
 */
export interface ModuleFacts {
	/** Modules of the bot's own it requires, as paths in dist. */
	requires: Set<string>;
	/** Those whose exports it reads while it loads, so it keeps a copy of the old value. */
	eager: Set<string>;
	/** Those it loads with `import()`, which hands out a copy of the exports. */
	importsLater: Set<string>;
	/** Those with a function handed to something that keeps it (a listener, a timer). */
	handsOver: Set<string>;
	/** Exported containers of other modules it changes, as `path#name`. */
	mutates: Set<string>;
	/** Variables that hold something a fresh copy would lose, by name. */
	state: Set<string>;
	/**
	 * The exports it passes on from other modules. Those cannot be defined a
	 * second time, so they have to be the same ones in both versions.
	 */
	passesOn: string;
	/** Modules it passes on whole (`export * from`): it takes the names they have when it loads. */
	stars: Set<string>;
	/** Those of `state` made by a call that may start something. */
	starts: Set<string>;
	/** Why it cannot be run a second time, in words, or empty. */
	blocks: string[];
}

export type Sources = Map<string, string>;

const MUTATORS = new Set([
	"set", "add", "delete", "clear", "push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill",
]);
/** Methods that give a new value and change nothing. */
const PURE_METHODS = new Set([
	"map", "filter", "flatMap", "flat", "join", "slice", "concat", "reduce", "some", "every", "find", "includes",
	"keys", "values", "entries", "fromEntries", "toLowerCase", "toUpperCase", "trim", "split", "replace",
	"replaceAll", "startsWith", "endsWith", "toString", "indexOf", "at", "has", "get", "test", "match", "repeat",
	"padStart", "padEnd", "cwd", "freeze", "resolve", "from", "of", "max", "min", "floor", "round", "ceil", "stringify",
]);
const PURE_GLOBALS = new Set(["Number", "String", "Boolean", "BigInt", "parseInt", "parseFloat", "RegExp"]);
const PURE_CLASSES = new Set(["Set", "Map", "WeakMap", "WeakSet", "RegExp", "URL", "Error", "Date", "TextEncoder", "TextDecoder"]);
/** Methods that answer with a new list or text. What is in the list is still the same. */
const COPIES = new Set([
	"map", "filter", "flatMap", "flat", "slice", "concat", "keys", "values", "entries", "from", "of", "split", "join",
	"toSorted", "toReversed", "toSpliced", "with", "trim", "replace", "replaceAll", "toString", "fromEntries",
]);
/** Methods that hand out something the thing itself holds. */
const HANDS_OUT = new Set(["get", "at", "find", "findLast", "pop", "shift", "next", "reduce"]);
/** Methods that run the function they are given, and are done with it. */
const RUNS_IT = new Set([
	"map", "filter", "flatMap", "reduce", "some", "every", "find", "findLast", "findIndex", "forEach", "sort", "toSorted",
	"from", "replace", "replaceAll", "then", "catch", "finally",
	// AsyncLocalStorage
	"run", "exit",
]);
/** Packages whose calls while a module loads only build a value. */
const BUILDERS = new Set(["zod", "discord.js", "node:path", "path"]);
/**
 * Calls into the bot's own modules that are safe to make again: a logger has
 * nothing of its own, and a settings file is read again from the disk, where
 * every change was already saved.
 */
const SAFE_CALLS = new Set([
	"lib/log/logger.js#logger",
	"lib/setting.js#readSetting",
	"lib/settingStore.js#settingStore",
]);
/** Calls that keep the function they are given. */
const KEEPERS = new Set(["on", "once", "addListener", "prependListener", "addEventListener", "setInterval", "watch"]);
const KEEPS_BY_NAME = /^(on|bind|start|watch|subscribe|configure)([A-Z]|$)/;
/** Listeners on these end with one message or one request. */
const SHORT_LIVED = /collector|^res\b|^req\b/i;

/** `(0, m.f)` and `(x)` without their brackets. */
function bare(node: ts.Expression): ts.Expression {
	if (ts.isParenthesizedExpression(node)) return bare(node.expression);
	if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) return bare(node.right);
	return node;
}

/** The variable an expression starts from: `a` in `a.b[c].d()`. */
function rootOf(node: ts.Expression): ts.Expression {
	const e = bare(node);
	if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isCallExpression(e) || ts.isNewExpression(e)) {
		return rootOf(e.expression);
	}
	return e;
}

/** `name` for `name` and `exports.name`, else null. */
function ownName(node: ts.Expression): string | null {
	const e = bare(node);
	if (ts.isIdentifier(e)) return e.text;
	if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "exports") return e.name.text;
	return null;
}

/** What tsc writes for an enum: `(function (E) {...})(E || (exports.E = E = {}))`. */
function isEnum(node: ts.Node): boolean {
	if (!ts.isCallExpression(node) || node.arguments.length !== 1) return false;
	const [argument] = node.arguments;
	return ts.isFunctionExpression(bare(node.expression)) && ts.isBinaryExpression(argument) &&
		argument.operatorToken.kind === ts.SyntaxKind.BarBarToken;
}

const isAssignment = (kind: ts.SyntaxKind) =>
	kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;

/**
 * What a change reaches: a module's own variable or export, or a variable
 * inside a function (or `this`). `again`: the variable is only given another
 * value, which nobody else sees.
 */
type Reached = { path: string; name: string } | { local: Declaration; again?: boolean } | { self: true };
interface Site {
	node: ts.Node;
	reached: Reached[];
}
/** One of the bot's own functions, and the module it is written in. */
interface Own {
	path: string;
	fn: ts.FunctionLikeDeclaration;
}

/** `a` and `b` in `[a, { b }] = ...`. */
function targets(node: ts.Expression): ts.Expression[] {
	const e = bare(node);
	if (ts.isArrayLiteralExpression(e)) return e.elements.flatMap(targets);
	if (ts.isSpreadElement(e)) return targets(e.expression);
	if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken) return targets(e.left);
	if (!ts.isObjectLiteralExpression(e)) return [e];
	return e.properties.flatMap((p) =>
		ts.isPropertyAssignment(p) ? targets(p.initializer) : ts.isShorthandPropertyAssignment(p) ? [p.name] : ts.isSpreadAssignment(p) ? targets(p.expression) : [],
	);
}

const within = (node: ts.Node, outer: ts.Node) =>
	node.getSourceFile() === outer.getSourceFile() && node.pos >= outer.pos && node.end <= outer.end;

/** Whether the call a function is an argument of runs it at once. */
function runNow(fn: ts.Node): boolean {
	let at = fn;
	while (ts.isParenthesizedExpression(at.parent)) at = at.parent;
	const call = at.parent;
	if (ts.isNewExpression(call)) return call.expression.getText() === "Promise";
	if (!ts.isCallExpression(call)) return false;
	if (bare(call.expression) === fn) return true;
	const callee = bare(call.expression);
	return ts.isPropertyAccessExpression(callee) && RUNS_IT.has(callee.name.text);
}

/** The function a node really runs in: one that is run on the spot belongs to the one around it. */
function runsIn(node: ts.Node): ts.FunctionLikeDeclaration | null {
	let fn = functionAround(node);
	while (fn && runNow(fn)) fn = functionAround(fn);
	return fn;
}

interface Parsed {
	file: ts.SourceFile;
	scopes: Scopes;
	/** Every name it exports itself, without those behind `export *`. */
	exported: Set<string>;
	/** `export { f } from "./x"`: the name, and where it comes from. */
	passed: Map<string, { path: string; name: string }>;
	/** `export * from`: modules of the bot's own, and packages by name. */
	stars: { path: string | null; name: string }[];
	/** The variable each required module is in, and which module that is. */
	imports: Map<string, { path: string | null; name: string }>;
	/** Functions at the top level, by name. */
	functions: Map<string, ts.FunctionLikeDeclaration>;
	/** What each top-level variable and export starts as, by name. */
	values: Map<string, ts.Expression>;
}

export class ModuleReader {
	private parsed = new Map<string, Parsed>();
	private known = new Map<string, ModuleFacts>();
	private pure = new Map<string, boolean>();
	private sites = new Map<string, { changes: Site[]; calls: { call: ts.CallExpression; own: Own }[] }>();
	private changedParameters = new Map<ts.Node, Set<number>>();
	private keptParameters = new Map<ts.Node, Map<string, boolean>>();
	/** Parameters that hold a builder, in the functions being read right now. */
	private options: string[] = [];

	/** `sources` is every compiled module, by its path in dist (`lib/lyrics.js`). */
	constructor(readonly sources: Sources) {}

	/** The module a specifier means when `from` requires it, or null for a package. */
	resolve(from: string, specifier: string): string | null {
		if (!specifier.startsWith(".")) return null;
		const path = normalize(join(dirname(from), specifier));
		for (const candidate of [path, `${path}.js`, `${path}/index.js`]) {
			if (this.sources.has(candidate)) return candidate;
		}
		return path;
	}

	private parse(path: string): Parsed {
		const before = this.parsed.get(path);
		if (before) return before;
		const file = ts.createSourceFile(path, this.sources.get(path) ?? "", ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
		const imports: Parsed["imports"] = new Map();
		const functions: Parsed["functions"] = new Map();
		const values: Parsed["values"] = new Map();
		const exported = new Set<string>();
		const passed: Parsed["passed"] = new Map();
		const stars: Parsed["stars"] = [];
		const passes = (e: ts.CallExpression) => {
			const [first, second] = e.arguments;
			if (e.expression.getText() === "__exportStar" && first) {
				const specifier = this.required(first);
				if (specifier !== null) stars.push({ path: this.resolve(path, specifier), name: specifier });
			}
			if (e.expression.getText() !== "Object.defineProperty" || first?.getText() !== "exports" || !ts.isStringLiteral(second)) return;
			if (second.text === "__esModule") return;
			exported.add(second.text);
			const [, variable, name] = /return (\w+)\.(\w+)/.exec(e.arguments[2]?.getText() ?? "") ?? [];
			const from = variable && imports.get(variable)?.path;
			if (from) passed.set(second.text, { path: from, name });
		};
		for (const statement of file.statements) {
			if (ts.isExpressionStatement(statement)) {
				if (ts.isCallExpression(statement.expression)) passes(statement.expression);
				let e = statement.expression;
				while (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
					if (e.left.getText().startsWith("exports.")) exported.add(ownName(e.left)!);
					e = e.right;
				}
			}
			if (ts.isFunctionDeclaration(statement) && statement.name) functions.set(statement.name.text, statement);
			if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)) {
				const { left, right } = statement.expression;
				const name = ownName(left);
				if (name && !ts.isBinaryExpression(right)) {
					values.set(name, right);
					if (isFunction(right)) functions.set(name, right);
				}
			}
			if (!ts.isVariableStatement(statement)) continue;
			for (const { name, initializer } of statement.declarationList.declarations) {
				if (!initializer || !ts.isIdentifier(name)) continue;
				values.set(name.text, initializer);
				if (isFunction(initializer)) functions.set(name.text, initializer);
				const specifier = this.required(initializer);
				if (specifier !== null) imports.set(name.text, { path: this.resolve(path, specifier), name: specifier });
			}
		}
		const parsed = { file, imports, functions, values, exported, passed, stars, scopes: new Scopes(file) };
		this.parsed.set(path, parsed);
		return parsed;
	}

	/** The specifier in `require("x")`, bare or in tsc's import helpers. */
	private required(node: ts.Expression): string | null {
		if (!ts.isCallExpression(node)) return null;
		const [first] = node.arguments;
		if (ts.isIdentifier(node.expression)) {
			if (node.expression.text === "require") return first && ts.isStringLiteral(first) ? first.text : null;
			if (/^__import(Default|Star)$/.test(node.expression.text) && first) return this.required(first);
		}
		return null;
	}

	/**
	 * The package an expression starts from, when it is one that only builds
	 * values: a zod schema, a slash command. The builder a chain hands to its own
	 * functions (`addStringOption((option) => ...)`) counts too.
	 */
	private built(path: string, node: ts.Expression, depth = 0): string | null {
		if (depth > 10) return null;
		if (isFunction(node)) return node.body && !ts.isBlock(node.body) ? this.built(path, node.body, depth + 1) : null;
		const { imports, values } = this.parse(path);
		const root = rootOf(node);
		if (!ts.isIdentifier(root)) return null;
		const from = imports.get(root.text);
		if (from && !from.path) return BUILDERS.has(from.name) ? from.name : null;
		if (this.options.includes(root.text)) return "discord.js";
		// `schema.extend()`, `exports.schema.extend()`, `other_1.schema.extend()`
		let first: ts.Expression = bare(node);
		while (true) {
			const inner: ts.Expression | null =
				ts.isPropertyAccessExpression(first) || ts.isElementAccessExpression(first) || ts.isCallExpression(first) ? bare(first.expression) : null;
			if (!inner || inner === root) break;
			first = inner;
		}
		if (!from && root.text !== "exports") {
			const init = values.get(root.text);
			return init ? this.built(path, init, depth + 1) : null;
		}
		if (!ts.isPropertyAccessExpression(first)) return null;
		const home = from?.path ?? path;
		const init = this.sources.has(home) ? this.parse(home).values.get(first.name.text) : undefined;
		return init ? this.built(home, init, depth + 1) : null;
	}

	/** A call in SAFE_CALLS. */
	private safeCall(path: string, node: ts.CallExpression): boolean {
		const callee = bare(node.expression);
		if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) return false;
		return SAFE_CALLS.has(`${this.parse(path).imports.get(callee.expression.text)?.path}#${callee.name.text}`);
	}

	/** Whether evaluating `node` in `path` only makes a value: no state touched, nothing started. */
	private isPure(path: string, node: ts.Node, busy: Set<string>): boolean {
		const { imports, functions } = this.parse(path);
		const all = (nodes: readonly ts.Node[]) => nodes.every((n) => this.isPure(path, n, busy));
		// Made here, not run here. Where it is run is judged at the call.
		if (isFunction(node)) return true;
		if (ts.isCallExpression(node)) {
			if (this.required(node) !== null) return true;
			const callee = bare(node.expression);
			const builder = ts.isPropertyAccessExpression(callee) ? this.built(path, callee) : null;
			if (builder && ts.isPropertyAccessExpression(callee)) {
				const before = this.options;
				const named = node.arguments.map((a) => (isFunction(a) ? null : this.own(path, a)));
				const given = node.arguments.flatMap((a, i) => (isFunction(a) ? a : named[i]?.fn)?.parameters.map((p) => p.name.getText()) ?? []);
				this.options = [...before, ...given];
				try {
					return this.isPure(path, callee.expression, busy) &&
						// A schema keeps its functions for when it is used; the others run them now.
						node.arguments.every((a, i) => {
							const own = isFunction(a) ? { path, fn: a } : named[i];
							return own ? builder === "zod" || this.pureBody(own.path, own.fn, busy) : this.isPure(path, a, busy);
						});
				} finally {
					this.options = before;
				}
			}
			// A function handed to a call may well be run by it.
			for (const argument of node.arguments) {
				if (isFunction(argument) ? !this.pureBody(path, argument, busy) : !this.isPure(path, argument, busy)) return false;
				const named = isFunction(argument) ? null : this.own(path, argument);
				if (named && !this.pureFunction(named, busy)) return false;
			}
			if (isFunction(callee)) return this.pureBody(path, callee, busy);
			if (ts.isIdentifier(callee)) {
				if (PURE_GLOBALS.has(callee.text)) return true;
				const local = functions.get(callee.text);
				return local ? this.pureFunction({ path, fn: local }, busy) : false;
			}
			if (!ts.isPropertyAccessExpression(callee)) return false;
			const root = rootOf(callee);
			const from = ts.isIdentifier(root) ? imports.get(root.text) : undefined;
			if (from && !from.path) return false;
			if (from?.path && ts.isIdentifier(bare(callee.expression))) {
				if (this.safeCall(path, node)) return true;
				const target = this.own(path, callee);
				return target ? this.pureFunction(target, busy) : false;
			}
			return PURE_METHODS.has(callee.name.text) && this.isPure(path, callee.expression, busy);
		}
		if (ts.isNewExpression(node)) {
			const what = bare(node.expression);
			const root = rootOf(node.expression);
			const from = ts.isIdentifier(root) ? imports.get(root.text) : undefined;
			// The time it was loaded is not the same the next time.
			if (what.getText() === "Date" && !node.arguments?.length) return false;
			const known = (ts.isIdentifier(what) && PURE_CLASSES.has(what.text)) || (from && !from.path && BUILDERS.has(from.name));
			return Boolean(known) && all(node.arguments ?? []);
		}
		if (ts.isAwaitExpression(node) || ts.isYieldExpression(node) || ts.isTaggedTemplateExpression(node)) return false;
		if (ts.isDeleteExpression(node)) return false;
		if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind)) return false;
		if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
			(node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) return false;
		if (ts.isClassLike(node)) return false;
		let pure = true;
		ts.forEachChild(node, (child) => {
			pure &&= this.isPure(path, child, busy);
		});
		return pure;
	}

	private pureFunction({ path, fn: node }: Own, busy: Set<string>): boolean {
		const key = `${path}#${node.pos}`;
		const before = this.pure.get(key);
		if (before !== undefined) return before;
		if (busy.has(key)) return true;
		const pure = this.pureBody(path, node, new Set(busy).add(key));
		// Inside a cycle the answer leans on a guess, so only the outermost one is kept.
		if (busy.size === 0 || !pure) this.pure.set(key, pure);
		return pure;
	}

	/** Whether running a function only works on its own variables. */
	private pureBody(path: string, node: ts.FunctionLikeDeclaration, busy: Set<string>): boolean {
		if (!node.body) return true;
		const own = new Set<string>();
		const declared = (name: ts.BindingName) => {
			if (ts.isIdentifier(name)) own.add(name.text);
			else for (const e of name.elements) if (ts.isBindingElement(e)) declared(e.name);
		};
		const collect = (n: ts.Node) => {
			if (ts.isVariableDeclaration(n)) declared(n.name);
			ts.forEachChild(n, collect);
		};
		collect(node.body);
		const ownRoot = (e: ts.Expression) => {
			const root = rootOf(e);
			return ts.isIdentifier(root) && own.has(root.text);
		};
		const check = (n: ts.Node): boolean => {
			if (ts.isBinaryExpression(n) && isAssignment(n.operatorToken.kind)) return ownRoot(n.left) && check(n.right);
			if (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) {
				const steps = n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken;
				return steps ? ownRoot(n.operand) : check(n.operand);
			}
			if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
				MUTATORS.has(n.expression.name.text) && ownRoot(n.expression.expression)) return n.arguments.every(check);
			if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isAwaitExpression(n) || ts.isYieldExpression(n) ||
				ts.isTaggedTemplateExpression(n) || ts.isDeleteExpression(n) || ts.isClassLike(n) || isFunction(n)) {
				return this.isPure(path, n, busy);
			}
			let pure = true;
			ts.forEachChild(n, (child) => {
				pure &&= check(child);
			});
			return pure;
		};
		return check(node.body);
	}

	/** The names `export *` gives a module: they are copied once, as it loads. */
	starNames(path: string, busy = new Set<string>()): Set<string> {
		const names = new Set<string>();
		if (busy.has(path)) return names;
		busy.add(path);
		for (const star of this.parse(path).stars) {
			if (!star.path || !this.sources.has(star.path)) names.add(`* from ${star.name}`);
			else for (const name of [...this.parse(star.path).exported, ...this.starNames(star.path, busy)]) if (name !== "default") names.add(name);
		}
		return names;
	}

	/** The function an export is, wherever it was passed on from. */
	private exportedFunction(path: string, name: string, depth = 0): Own | null {
		if (!this.sources.has(path) || depth > 10) return null;
		const { functions, exported, passed, stars } = this.parse(path);
		const fn = functions.get(name);
		if (fn) return { path, fn };
		const from = passed.get(name);
		if (from) return this.exportedFunction(from.path, from.name, depth + 1);
		if (exported.has(name)) return null;
		for (const star of stars) {
			const found = star.path && this.exportedFunction(star.path, name, depth + 1);
			if (found) return found;
		}
		return null;
	}

	/** The bot's own function an expression names: `f`, `exports.f`, `other_1.f`. */
	private own(path: string, node: ts.Expression): Own | null {
		const e = bare(node);
		const { functions, imports, scopes } = this.parse(path);
		if (ts.isIdentifier(e)) {
			const is = scopes.find(e);
			if (is && ts.isFunctionDeclaration(is)) return { path, fn: is };
			const init = is && ts.isVariableDeclaration(is) ? is.initializer : undefined;
			return init && isFunction(init) ? { path, fn: init } : null;
		}
		if (!ts.isPropertyAccessExpression(e) || !ts.isIdentifier(e.expression)) return null;
		if (e.expression.text === "exports") {
			const fn = functions.get(e.name.text);
			return fn ? { path, fn } : null;
		}
		const from = imports.get(e.expression.text)?.path;
		return from ? this.exportedFunction(from, e.name.text) : null;
	}

	/**
	 * What an expression may be (part of): the variables of modules and of
	 * functions it comes from. `inside` asks where what it holds comes from: a
	 * copy of a list is new, the things in it are not.
	 */
	private reached(path: string, node: ts.Expression, inside = false, seen = new Set<ts.Node>()): Reached[] {
		const e = bare(node);
		const { imports, scopes } = this.parse(path);
		const through = (n: ts.Expression, deeper = inside) => this.reached(path, n, deeper, seen);
		if (e.kind === ts.SyntaxKind.ThisKeyword) return [{ self: true }];
		if (ts.isIdentifier(e)) {
			const is = scopes.find(e);
			if (!is || imports.has(e.text)) return [];
			if (!functionAround(is)) return [{ path, name: e.text }];
			if (seen.has(is)) return [];
			seen.add(is);
			return [{ local: is }, ...scopes.sources(is).flatMap((s) => through(s.value, inside || s.inside))];
		}
		if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
			if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
				if (e.expression.text === "exports") return [{ path, name: e.name.text }];
				const from = imports.get(e.expression.text);
				if (from) return from.path ? [{ path: from.path, name: e.name.text }] : [];
			}
			return through(e.expression, true);
		}
		if (ts.isCallExpression(e)) {
			const callee = bare(e.expression);
			if (ts.isPropertyAccessExpression(callee)) {
				const on = callee.expression.getText();
				if (on === "Object" || on === "Array") {
					if (callee.name.text === "assign" && e.arguments[0]) return through(e.arguments[0]);
					return inside ? e.arguments.flatMap((a) => through(a, true)) : [];
				}
				if (COPIES.has(callee.name.text)) return inside ? through(callee.expression, true) : [];
				if (HANDS_OUT.has(callee.name.text)) return through(callee.expression, true);
			}
			const own = this.own(path, callee);
			if (!own || seen.has(own.fn) || !own.fn.body) return [];
			seen.add(own.fn);
			const answers: ts.Expression[] = [];
			if (!ts.isBlock(own.fn.body)) answers.push(own.fn.body);
			const collect = (n: ts.Node) => {
				if (isFunction(n)) return;
				if (ts.isReturnStatement(n) && n.expression) answers.push(n.expression);
				ts.forEachChild(n, collect);
			};
			if (ts.isBlock(own.fn.body)) collect(own.fn.body);
			// Its own variables are new each time; a module's are not.
			return answers.flatMap((a) => this.reached(own.path, a, inside, seen)).filter((r) => "path" in r);
		}
		if (ts.isAwaitExpression(e) || ts.isSpreadElement(e)) return through(e.expression);
		if (ts.isConditionalExpression(e)) return [...through(e.whenTrue), ...through(e.whenFalse)];
		if (ts.isBinaryExpression(e)) {
			const either = [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken];
			if (either.includes(e.operatorToken.kind) || isAssignment(e.operatorToken.kind)) return [...through(e.left), ...through(e.right)];
			return [];
		}
		if (inside && ts.isArrayLiteralExpression(e)) return e.elements.flatMap((x) => through(x, ts.isSpreadElement(x)));
		if (inside && ts.isObjectLiteralExpression(e)) {
			return e.properties.flatMap((p) =>
				ts.isPropertyAssignment(p) ? through(p.initializer, false) : ts.isShorthandPropertyAssignment(p) ? through(p.name, false) : ts.isSpreadAssignment(p) ? through(p.expression, true) : [],
			);
		}
		return [];
	}

	/** What `target = ...` or `target++` changes. */
	private assigned(path: string, target: ts.Expression): Reached[] {
		const e = bare(target);
		if (ts.isIdentifier(e)) {
			const is = this.parse(path).scopes.find(e);
			if (!is) return [];
			return functionAround(is) ? [{ local: is, again: true }] : [{ path, name: e.text }];
		}
		if (ts.isPropertyAccessExpression(e) && e.expression.getText() === "exports") return [{ path, name: e.name.text }];
		return ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) ? this.reached(path, e.expression) : [];
	}

	/** Every place a module changes something itself, and every call of the bot's own functions. */
	private sitesOf(path: string) {
		const before = this.sites.get(path);
		if (before) return before;
		const changes: Site[] = [];
		const calls: { call: ts.CallExpression; own: Own }[] = [];
		const visit = (node: ts.Node): void => {
			if (isEnum(node)) return;
			let reached: Reached[] = [];
			if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind)) {
				reached = (node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? targets(node.left) : [node.left]).flatMap((t) => this.assigned(path, t));
			} else if (ts.isDeleteExpression(node)) reached = this.assigned(path, node.expression);
			else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
				(node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
				reached = this.assigned(path, node.operand as ts.Expression);
			} else if (ts.isCallExpression(node)) {
				const callee = bare(node.expression);
				if (ts.isPropertyAccessExpression(callee) && MUTATORS.has(callee.name.text)) reached = this.reached(path, callee.expression);
				const [first] = node.arguments;
				if (/^Object\.(assign|definePropert(y|ies))$/.test(callee.getText()) && first && first.getText() !== "exports") reached = this.reached(path, first);
				const own = this.own(path, callee);
				if (own) calls.push({ call: node, own });
			}
			if (reached.length) changes.push({ node, reached });
			ts.forEachChild(node, visit);
		};
		visit(this.parse(path).file);
		const sites = { changes, calls };
		this.sites.set(path, sites);
		return sites;
	}

	/** Which of its arguments a function changes, by itself or through another. */
	private changesArguments({ path, fn }: Own): Set<number> {
		const before = this.changedParameters.get(fn);
		if (before) return before;
		const changed = new Set<number>();
		this.changedParameters.set(fn, changed);
		for (const { reached } of this.changesIn(path, fn)) {
			for (const r of reached) {
				if (!("local" in r) || r.again) continue;
				const at = declarationOf(r.local);
				const index = ts.isParameter(at) ? fn.parameters.indexOf(at) : -1;
				if (index >= 0) changed.add(index);
			}
		}
		return changed;
	}

	/** Every change made in a part of a module, also those a function it calls makes to what it is given. */
	private changesIn(path: string, part: ts.Node): Site[] {
		const { changes, calls } = this.sitesOf(path);
		const all = changes.filter(({ node }) => within(node, part));
		for (const { call, own } of calls) {
			if (!within(call, part)) continue;
			const reached = [...this.changesArguments(own)].flatMap((i) => (call.arguments[i] ? this.reached(path, call.arguments[i]) : []));
			if (reached.length) all.push({ node: call, reached });
		}
		return all;
	}

	/**
	 * Whether making a value makes something that goes on changing: a function
	 * that counts in a variable of the one that made it (`limiter(8)`).
	 */
	private makesState(path: string, init: ts.Expression): boolean {
		const seen = new Set<ts.Node>();
		const keeps = (home: string, part: ts.Node) =>
			this.changesIn(home, part).some(({ node, reached }) =>
				reached.some((r) => "self" in r || ("local" in r && within(r.local, part) && runsIn(r.local) !== runsIn(node))),
			);
		const visit = (home: string, node: ts.Node): boolean => {
			if (isFunction(node) || seen.has(node)) return false;
			seen.add(node);
			if (ts.isCallExpression(node) && !this.safeCall(home, node)) {
				const own = this.own(home, node.expression);
				if (own && !seen.has(own.fn)) {
					seen.add(own.fn);
					if (keeps(own.path, own.fn) || (own.fn.body && visit(own.path, own.fn.body))) return true;
				}
				for (const e of [bare(node.expression), ...node.arguments]) {
					if (isFunction(e) && (keeps(home, e) || (e.body && visit(home, e.body)))) return true;
				}
			}
			return ts.forEachChild(node, (child) => visit(home, child) || undefined) ?? false;
		};
		// `{ count: 0, next() { return ++this.count; } }`
		return this.changesIn(path, init).some(({ reached }) => reached.some((r) => "self" in r)) || visit(path, init);
	}

	/**
	 * Whether a function holds on to an argument after it is done, or to what is
	 * in its `property`. One that only calls it, or gives it to an object it was
	 * handed as well (a route given to the API), does not. Anything unclear does.
	 * With `making`, giving it back in the answer is fine.
	 */
	private keepsArgument({ path, fn }: Own, index: number, property: string | null, making: boolean): boolean {
		let known = this.keptParameters.get(fn);
		if (!known) this.keptParameters.set(fn, (known = new Map()));
		const key = `${index} ${property} ${making}`;
		const before = known.get(key);
		if (before !== undefined) return before;
		known.set(key, false);
		const parameter = fn.parameters[index];
		if (!parameter || !fn.body) return false;
		const { scopes } = this.parse(path);
		const checking = new Set<ts.Node>();
		/** Whether every use of a name passes. */
		const allPass = (declared: ts.Node, wanted: string | null): boolean => {
			if (checking.has(declared)) return true;
			checking.add(declared);
			let all = true;
			const visit = (node: ts.Node) => {
				if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
					const is = scopes.find(node);
					if (is && is.name !== node && declarationOf(is) === declared) {
						// `{ onMove }`: only the one asked about.
						const other = wanted && ts.isBindingElement(is) && !is.dotDotDotToken && (is.propertyName ?? is.name).getText() !== wanted;
						if (!other && !passes(node, wanted && !ts.isBindingElement(is) ? wanted : null)) all = false;
					}
				}
				ts.forEachChild(node, visit);
			};
			visit(fn.body!);
			return all;
		};
		/** Whether a function, or the argument, is only used here, for as long as the call runs. */
		const passes = (node: ts.Expression, wanted: string | null = null): boolean => {
			let at: ts.Node = node;
			while (ts.isParenthesizedExpression(at.parent) || (ts.isPropertyAccessExpression(at.parent) && at.parent.expression === at)) {
				at = at.parent;
				if (!wanted || !ts.isPropertyAccessExpression(at)) continue;
				if (at.name.text !== wanted) return true;
				wanted = null;
			}
			const up = at.parent;
			if (ts.isCallExpression(up) || ts.isNewExpression(up)) {
				const callee = bare(up.expression);
				if (up.expression === at || callee === at) return ends(up);
				const i = (up.arguments as readonly ts.Node[] | undefined)?.indexOf(at) ?? -1;
				if (runNow(at) || /^(setTimeout|setImmediate|queueMicrotask)$/.test(callee.getText())) return ends(up);
				const own = this.own(path, callee);
				if (own) return !this.keepsArgument(own, i, wanted, false) && ends(up);
				const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
				const root = rootOf(callee);
				const on = ts.isIdentifier(root) ? scopes.find(root) : null;
				return Boolean(on && ts.isParameter(on) && !KEEPERS.has(name) && !MUTATORS.has(name)) && ends(up);
			}
			if (ts.isPrefixUnaryExpression(up) || ts.isTypeOfExpression(up) || ts.isIfStatement(up) || ts.isExpressionStatement(up) || ts.isAwaitExpression(up)) return ends(up);
			if (ts.isConditionalExpression(up) && up.condition === at) return ends(up);
			if (ts.isVariableDeclaration(up) && up.initializer === at && functionAround(up)) return allPass(up, wanted) && ends(up);
			if (making && (ts.isReturnStatement(up) || ts.isArrowFunction(up) || ts.isPropertyAssignment(up) || ts.isShorthandPropertyAssignment(up))) return true;
			return ts.isBinaryExpression(up) && !isAssignment(up.operatorToken.kind) && up.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken && ends(up);
		};
		/** Whether the function around `node` is itself over when this one is. */
		const ends = (node: ts.Node): boolean => {
			const around = functionAround(node);
			if (!around || around === fn) return true;
			if (ts.isFunctionDeclaration(around)) return allPass(around, null);
			return (ts.isArrowFunction(around) || ts.isFunctionExpression(around)) && passes(around);
		};
		const kept = !allPass(parameter, property);
		known.set(key, kept);
		return kept;
	}

	facts(path: string): ModuleFacts {
		const before = this.known.get(path);
		if (before) return before;
		const { file, imports } = this.parse(path);
		const facts: ModuleFacts = {
			requires: new Set(),
			eager: new Set(),
			importsLater: new Set(),
			handsOver: new Set(),
			mutates: new Set(),
			state: new Set(),
			passesOn: "",
			stars: new Set(),
			starts: new Set(),
			blocks: [],
		};
		const block = (why: string) => {
			if (!facts.blocks.includes(why)) facts.blocks.push(why);
		};
		for (const { path: target } of imports.values()) if (target) facts.requires.add(target);
		this.walk(path, file, facts, block);
		this.loading(path, file, facts, block);
		this.known.set(path, facts);
		return facts;
	}

	/** Everything in the module, whenever it runs. */
	private walk(path: string, file: ts.SourceFile, facts: ModuleFacts, block: (why: string) => void) {
		const { imports, scopes, values } = this.parse(path);
		const saved = (name: string) => {
			const init = values.get(name);
			return Boolean(init && ts.isCallExpression(init) && this.safeCall(path, init));
		};
		for (const { node, reached } of this.changesIn(path, file)) {
			for (const r of reached) {
				if (!("path" in r)) continue;
				if (r.path !== path) facts.mutates.add(`${r.path}#${r.name}`);
				// A change made from inside a function is one a fresh copy would lose.
				else if (functionAround(node) && !saved(r.name)) facts.state.add(r.name);
			}
		}
		/** The bot's own functions given to something that keeps them, also inside an object or by another name. */
		const handed = (args: readonly ts.Expression[]) => {
			const seen = new Set<ts.Node>();
			const visit = (node: ts.Node, direct: boolean): void => {
				if (isFunction(node) || seen.has(node)) return;
				seen.add(node);
				if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
					const from = imports.get(node.expression.text)?.path;
					const own = from ? this.own(path, node) : null;
					if (from && (direct || own)) facts.handsOver.add(from);
					if (own) facts.handsOver.add(own.path);
					return;
				}
				if (ts.isIdentifier(node)) {
					const is = scopes.find(node);
					if (is && !imports.has(node.text)) for (const { value } of scopes.sources(is)) visit(bare(value), false);
					return;
				}
				if (ts.isCallExpression(node)) return;
				ts.forEachChild(node, (child) => visit(child, false));
			};
			for (const argument of args) visit(bare(argument), true);
		};
		/** Whether the function called keeps an argument that is a function, or a function in it. */
		const keeps = (own: Own, argument: ts.Expression, index: number): boolean => {
			const e = bare(argument);
			// While loading, what the call gives back becomes this module's own.
			const making = !functionAround(argument);
			if (!ts.isObjectLiteralExpression(e)) return holdsFunction(e) && this.keepsArgument(own, index, null, making);
			return e.properties.some((p) => {
				const inside = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : null;
				return (ts.isMethodDeclaration(p) || (inside && holdsFunction(inside))) && this.keepsArgument(own, index, p.name!.getText(), making);
			});
		};
		/** Whether an argument is a function, or an object with one in it. */
		const holdsFunction = (node: ts.Expression): boolean => {
			const e = bare(node);
			if (isFunction(e) || this.own(path, e)) return true;
			return ts.isObjectLiteralExpression(e) &&
				e.properties.some((p) => ts.isMethodDeclaration(p) || (ts.isPropertyAssignment(p) && holdsFunction(p.initializer)) ||
					(ts.isShorthandPropertyAssignment(p) && holdsFunction(p.name)));
		};
		/** Whether a timer starts something that may start it again: a function of the module, or the one it is in. */
		const repeats = (call: ts.CallExpression): boolean => {
			const [first] = call.arguments;
			if (!first) return false;
			const again = ({ path: home, fn }: Own) => home === path && (!functionAround(fn) || within(call, fn));
			const named = isFunction(first) ? null : this.own(path, first);
			if (named) return again(named);
			let found = false;
			const visit = (node: ts.Node) => {
				const own = ts.isCallExpression(node) ? this.own(path, node.expression) : null;
				if (own && within(call, own.fn)) found = true;
				ts.forEachChild(node, visit);
			};
			visit(first);
			return found;
		};
		// Commands only run when someone uses one, so what they listen to ends with it.
		const perUse = path.startsWith("commands/");
		const visit = (node: ts.Node): void => {
			if (isEnum(node)) return;
			if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind) && functionAround(node) &&
				this.assigned(path, node.left).some((r) => "path" in r)) handed([node.right]);
			if (ts.isCallExpression(node)) {
				const callee = bare(node.expression);
				if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
					const [what] = node.arguments;
					const target = what && ts.isStringLiteral(what) ? this.resolve(path, what.text) : null;
					if (target) facts.importsLater.add(target);
					block("it loads a module with import()");
				}
				const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
				const receiver = ts.isPropertyAccessExpression(callee) ? callee.expression.getText() : "";
				const own = this.own(path, callee);
				if (KEEPERS.has(name)) {
					if (SHORT_LIVED.test(receiver)) return ts.forEachChild(node, visit);
					handed(node.arguments);
					if (!perUse) block(name === "setInterval" ? "it runs a timer" : "it listens for events");
				} else if (name === "setTimeout" && !own) {
					if (!perUse && repeats(node)) block("it runs a timer");
				} else if (KEEPS_BY_NAME.test(name) && ts.isPropertyAccessExpression(callee)) {
					handed(node.arguments);
					if (!perUse && node.arguments.some(isFunction)) block(`it hands a function to ${name}()`);
				} else if (own && !this.safeCall(path, node)) {
					const kept = node.arguments.filter((a, i) => keeps(own, a, i));
					handed(kept);
					if (kept.length && !perUse && own.path !== path) block(`it hands a function to ${name}()`);
				} else if (ts.isPropertyAccessExpression(callee) && MUTATORS.has(name)) {
					const into = this.reached(path, callee.expression).filter((r) => "path" in r);
					if (into.length) handed(node.arguments);
					if (into.some((r) => r.path !== path) && node.arguments.some(holdsFunction)) block(`it hands a function to ${callee.getText()}()`);
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(file);
	}

	/** What happens while the module loads. */
	private loading(path: string, file: ts.SourceFile, facts: ModuleFacts, block: (why: string) => void) {
		const seen = new Set<ts.Node>();
		/** Reads of other modules made now, not later from inside a function. `home` is where the code is. */
		const reads = (home: string, node: ts.Node, making: boolean) => {
			if (seen.has(node)) return;
			seen.add(node);
			if (isFunction(node)) return;
			// A call on its own (`start()`) makes nothing the module would keep.
			if (node.parent === file) making = !(ts.isExpressionStatement(node) && ts.isCallExpression(node.expression));
			const { imports } = this.parse(home);
			const { parent } = node;
			// `other_1.name`, or `other_1` itself handed to something.
			if (ts.isIdentifier(node) && imports.has(node.text) && !(ts.isVariableDeclaration(parent) && parent.name === node) &&
				!(ts.isPropertyAccessExpression(parent) && parent.name === node)) {
				const from = imports.get(node.text)?.path;
				if (from && from !== path) facts.eager.add(from);
			}
			if (ts.isCallExpression(node)) {
				const callee = bare(node.expression);
				// Functions a call is given, and its own when made on the spot, may run now.
				const kept = ts.isPropertyAccessExpression(callee) &&
					(KEEPERS.has(callee.name.text) || this.built(home, callee) === "zod");
				// (A listener or a schema runs later, and reads what is there then.)
				for (const f of [callee, ...(kept ? [] : node.arguments)]) {
					if (isFunction(f)) {
						if (f.body) reads(home, f.body, making);
						continue;
					}
					const own = this.safeCall(home, node) ? null : this.own(home, f);
					if (!own?.fn.body || (!making && (own.path !== path || f !== callee))) continue;
					if (own.path !== path) facts.eager.add(own.path);
					reads(own.path, own.fn.body, making);
				}
				if (home === path && callee.getText() === "Object.defineProperty" && node.arguments[0]?.getText() === "exports" &&
					!/__esModule/.test(node.arguments[1]?.getText() ?? "")) facts.passesOn += `${node.getText()}\n`;
			}
			ts.forEachChild(node, (child) => reads(home, child, making));
		};
		reads(path, file, false);

		const value = (name: string, init: ts.Expression) => {
			const e = bare(init);
			const empty =
				(ts.isNewExpression(e) && /^(Weak)?(Map|Set)$/.test(e.expression.getText()) && !e.arguments?.length) ||
				(ts.isArrayLiteralExpression(e) && e.elements.length === 0) ||
				(ts.isObjectLiteralExpression(e) && e.properties.length === 0);
			// Made empty is made to be filled.
			if (empty) facts.state.add(name);
			else if (ts.isClassLike(e)) this.classBlock(e, block);
			else if (!this.isPure(path, init, new Set())) {
				facts.state.add(name);
				facts.starts.add(name);
			} else if (this.makesState(path, init)) facts.state.add(name);
		};
		for (const statement of file.statements) {
			if (ts.isFunctionDeclaration(statement) || ts.isEmptyStatement(statement)) continue;
			if (ts.isClassDeclaration(statement)) {
				this.classBlock(statement, block);
				continue;
			}
			if (ts.isVariableStatement(statement)) {
				for (const { name, initializer } of statement.declarationList.declarations) {
					// tsc's own helpers (`var __importDefault = ...`).
					if (!initializer || name.getText().startsWith("__")) continue;
					value(name.getText(), initializer);
				}
				continue;
			}
			if (ts.isExpressionStatement(statement)) {
				const e = statement.expression;
				if (ts.isStringLiteral(e) || (ts.isVoidExpression(e) && this.isPure(path, e, new Set()))) continue;
				if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
					// `exports.a = exports.b = value`
					let right: ts.Expression = e;
					let name: string | null = null;
					let ours = true;
					while (ts.isBinaryExpression(right) && right.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
						name = ownName(right.left);
						ours &&= right.left.getText().startsWith("exports.");
						right = right.right;
					}
					if (ours && name) {
						value(name, right);
						continue;
					}
				}
				if (ts.isCallExpression(e)) {
					const callee = bare(e.expression);
					if (callee.getText() === "Object.defineProperty" && e.arguments[0]?.getText() === "exports") continue;
					if (ts.isIdentifier(callee) && callee.text === "__exportStar") {
						facts.passesOn += `${e.getText()}\n`;
						const from = this.resolve(path, this.required(e.arguments[0]) ?? "");
						if (from) {
							facts.stars.add(from);
							facts.requires.add(from);
						}
						continue;
					}
					if (isEnum(e)) continue;
				}
			}
			block("it does work while it loads");
		}
	}

	/** Objects made from the old class stay in use, with the old methods. */
	private classBlock(node: ts.ClassLikeDeclaration, block: (why: string) => void) {
		const parent = node.heritageClauses?.[0]?.types[0]?.expression.getText() ?? "";
		if (!/^\w*Error$/.test(parent)) block(`it defines the class ${node.name?.text ?? "it exports"}`);
	}
}
