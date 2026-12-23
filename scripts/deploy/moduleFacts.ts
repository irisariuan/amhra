import ts from "typescript";
import { dirname, join, normalize } from "node:path/posix";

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
const PURE_GLOBALS = new Set(["Number", "String", "Boolean", "BigInt", "Symbol", "parseInt", "parseFloat", "RegExp"]);
const PURE_CLASSES = new Set(["Set", "Map", "WeakMap", "WeakSet", "RegExp", "URL", "Error", "Date", "TextEncoder", "TextDecoder"]);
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

function isFunction(node: ts.Node): node is ts.FunctionLikeDeclaration {
	return (
		ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) ||
		ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isAccessor(node)
	);
}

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

interface Parsed {
	file: ts.SourceFile;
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
		for (const statement of file.statements) {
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
		const parsed = { file, imports, functions, values };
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
				const given = node.arguments.flatMap((a) => (isFunction(a) ? a.parameters.map((p) => p.name.getText()) : []));
				this.options = [...before, ...given];
				try {
					return this.isPure(path, callee.expression, busy) &&
						// A schema keeps its functions for when it is used; the others run them now.
						node.arguments.every((a) => (isFunction(a) ? builder === "zod" || this.pureBody(path, a, busy) : this.isPure(path, a, busy)));
				} finally {
					this.options = before;
				}
			}
			// A function handed to a call may well be run by it.
			for (const argument of node.arguments) {
				if (isFunction(argument) ? !this.pureBody(path, argument, busy) : !this.isPure(path, argument, busy)) return false;
			}
			if (isFunction(callee)) return this.pureBody(path, callee, busy);
			if (ts.isIdentifier(callee)) {
				if (PURE_GLOBALS.has(callee.text)) return true;
				const local = functions.get(callee.text);
				return local ? this.pureFunction(path, callee.text, local, busy) : false;
			}
			if (!ts.isPropertyAccessExpression(callee)) return false;
			const root = rootOf(callee);
			const from = ts.isIdentifier(root) ? imports.get(root.text) : undefined;
			if (from && !from.path) return false;
			if (from?.path && ts.isIdentifier(bare(callee.expression))) {
				if (this.safeCall(path, node)) return true;
				const target = this.sources.has(from.path) ? this.parse(from.path).functions.get(callee.name.text) : undefined;
				return target ? this.pureFunction(from.path, callee.name.text, target, busy) : false;
			}
			return PURE_METHODS.has(callee.name.text) && this.isPure(path, callee.expression, busy);
		}
		if (ts.isNewExpression(node)) {
			const what = bare(node.expression);
			const root = rootOf(node.expression);
			const from = ts.isIdentifier(root) ? imports.get(root.text) : undefined;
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

	private pureFunction(path: string, name: string, node: ts.FunctionLikeDeclaration, busy: Set<string>): boolean {
		const key = `${path}#${name}`;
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
		const { imports } = this.parse(path);
		const top = new Set<string>();
		for (const statement of file.statements) {
			if (!ts.isVariableStatement(statement)) continue;
			for (const { name } of statement.declarationList.declarations) {
				if (ts.isIdentifier(name) && !imports.has(name.text)) top.add(name.text);
			}
		}
		const exported = new Set<string>();
		/** A change made from inside a function is one a fresh copy would lose. */
		const changed = (target: ts.Expression, inFunction: boolean) => {
			const e = bare(target);
			const direct = ownName(e);
			const holder = ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) ? ownName(e.expression) : null;
			const saved = (name: string) => {
				const init = this.parse(path).values.get(name);
				return Boolean(init && ts.isCallExpression(init) && this.safeCall(path, init));
			};
			for (const name of [direct, holder]) if (name && !saved(name) && inFunction && (top.has(name) || exported.has(name))) facts.state.add(name);
			// `other_1.THING.add(...)` and `other_1.THING.x = ...`
			if (ts.isPropertyAccessExpression(e)) {
				for (const at of [e, bare(e.expression)]) {
					if (!ts.isPropertyAccessExpression(at) || !ts.isIdentifier(at.expression)) continue;
					const from = imports.get(at.expression.text)?.path;
					if (from) facts.mutates.add(`${from}#${at.name.text}`);
				}
			}
		};
		/** The bot's own functions given to something that keeps them. */
		const handed = (args: readonly ts.Expression[]) => {
			for (const argument of args) {
				const e = bare(argument);
				if (!ts.isPropertyAccessExpression(e) || !ts.isIdentifier(e.expression)) continue;
				const from = imports.get(e.expression.text)?.path;
				if (from) facts.handsOver.add(from);
			}
		};
		// Commands only run when someone uses one, so what they listen to ends with it.
		const perUse = path.startsWith("commands/");
		const visit = (node: ts.Node, inFunction: boolean): void => {
			if (isEnum(node)) return;
			if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind)) {
				if (!inFunction && ts.isPropertyAccessExpression(node.left)) {
					const name = ownName(node.left);
					if (name) exported.add(name);
				}
				changed(node.left, inFunction);
			}
			if (ts.isDeleteExpression(node)) changed(node.expression, inFunction);
			if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
				(node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
				changed(node.operand as ts.Expression, inFunction);
			}
			if (ts.isCallExpression(node)) {
				const callee = bare(node.expression);
				if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
					const [what] = node.arguments;
					const target = what && ts.isStringLiteral(what) ? this.resolve(path, what.text) : null;
					if (target) facts.importsLater.add(target);
					block("it loads a module with import()");
				}
				if (ts.isPropertyAccessExpression(callee) && MUTATORS.has(callee.name.text)) changed(callee.expression, inFunction);
				if (callee.getText() === "Object.assign" && node.arguments[0]) changed(node.arguments[0], inFunction);
				const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
				const receiver = ts.isPropertyAccessExpression(callee) ? callee.expression.getText() : "";
				if (KEEPERS.has(name)) {
					if (SHORT_LIVED.test(receiver)) return ts.forEachChild(node, (child) => visit(child, inFunction));
					handed(node.arguments);
					if (!perUse) block(name === "setInterval" ? "it runs a timer" : "it listens for events");
				} else if (KEEPS_BY_NAME.test(name) && ts.isPropertyAccessExpression(callee)) {
					handed(node.arguments);
					if (!perUse && node.arguments.some(isFunction)) block(`it hands a function to ${name}()`);
				}
			}
			ts.forEachChild(node, (child) => visit(child, inFunction || isFunction(node)));
		};
		visit(file, false);
	}

	/** What happens while the module loads. */
	private loading(path: string, file: ts.SourceFile, facts: ModuleFacts, block: (why: string) => void) {
		const { imports, functions } = this.parse(path);
		const seen = new Set<ts.Node>();
		/** Reads of other modules made now, not later from inside a function. */
		const reads = (node: ts.Node) => {
			if (seen.has(node)) return;
			seen.add(node);
			if (isFunction(node)) return;
			if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
				const from = imports.get(node.expression.text)?.path;
				if (from) facts.eager.add(from);
			}
			if (ts.isCallExpression(node)) {
				const callee = bare(node.expression);
				// Functions a call is given, and its own when made on the spot, may run now.
				const kept = ts.isPropertyAccessExpression(callee) &&
					(KEEPERS.has(callee.name.text) || this.built(path, callee) === "zod");
				// (A listener or a schema runs later, and reads what is there then.)
				for (const f of [callee, ...(kept ? [] : node.arguments)]) if (isFunction(f) && f.body) reads(f.body);
				const local = ts.isIdentifier(callee) ? functions.get(callee.text) : undefined;
				if (local?.body) reads(local.body);
				if (callee.getText() === "Object.defineProperty" && node.arguments[0]?.getText() === "exports" &&
					!/__esModule/.test(node.arguments[1]?.getText() ?? "")) facts.passesOn += `${node.getText()}\n`;
			}
			ts.forEachChild(node, reads);
		};
		reads(file);

		const value = (name: string, init: ts.Expression) => {
			const e = bare(init);
			const empty =
				(ts.isNewExpression(e) && /^(Weak)?(Map|Set)$/.test(e.expression.getText()) && !e.arguments?.length) ||
				(ts.isArrayLiteralExpression(e) && e.elements.length === 0) ||
				(ts.isObjectLiteralExpression(e) && e.properties.length === 0);
			// Made empty is made to be filled.
			if (empty) facts.state.add(name);
			else if (ts.isClassLike(e)) this.classBlock(e, block);
			else if (!this.isPure(path, init, new Set())) facts.state.add(name);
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
