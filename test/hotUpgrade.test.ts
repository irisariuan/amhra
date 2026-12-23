import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import { type DeployState, readDeployState, writeDeployState } from "../lib/deploy";
import { readDeployHistory } from "../lib/deployHistory";
import { swapModules } from "../lib/hotSwap";
import { hotRelease } from "../lib/hotUpgrade";
import { applyHot, rollBack } from "../scripts/deploy/apply";
import { outside, stageHot } from "../scripts/deploy/hot";
import { MAY_START_OVER, planHot } from "../scripts/deploy/hotPlan";

/**
 * Taking a release in without a restart: which ones can be, the replacing of
 * modules in a running program, and the files put in place under it.
 */

let root: string;
const saved = { ...process.env };
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "amhra-hot-")));
	process.env.AMHRA_DEPLOY_STATE = join(root, "home", "state.json");
	process.env.AMHRA_DEPLOY_HOME = join(root, "home");
	process.env.AMHRA_STAGING = join(root, "staging");
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	process.env = { ...saved };
});

/** What tsc makes of each file, by its path in dist. (`.cts`: CommonJS, with `import()` kept, as the build has it.) */
function compile(files: Record<string, string>): Map<string, string> {
	const compilerOptions = { module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ESNext, esModuleInterop: true, removeComments: true };
	return new Map(
		Object.entries(files).map(([path, text]) => [`${path}.js`, ts.transpileModule(text, { compilerOptions, fileName: "it.cts" }).outputText]),
	);
}
function write(dir: string, files: Iterable<[string, string]>) {
	for (const [path, text] of files) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
}

const BOT = {
	index: `import { start } from "./lib/player"; start();`,
	"lib/player": `const songs = new Map<string, string>(); export function start() { songs.set("a", "b"); }`,
	"lib/text": `export const HELLO = "hi"; export function greet(name: string) { return HELLO + " " + name; }`,
	"commands/slash/hello": `import { SlashCommandBuilder } from "discord.js"; import { greet } from "../../lib/text";
		export default { data: new SlashCommandBuilder().setName("hello").addStringOption((o) => o.setName("who")), execute: () => greet("you") };`,
};
const plan = (before: Record<string, string>, after: Record<string, string>) => planHot(compile(before), compile({ ...before, ...after }));
const reason = (before: Record<string, string>, after: Record<string, string>) => {
	const made = plan(before, after);
	return made.hot ? "none" : made.reason;
};

describe("which code can be replaced while the bot runs", () => {
	test("functions, fixed values and commands", () => {
		expect(plan(BOT, { "lib/text": `export const HELLO = "hey"; export function greet(name: string) { return HELLO + name; }` })).toEqual({
			hot: true, replace: ["lib/text.js"], add: [],
		});
		expect(plan(BOT, { "commands/slash/hello": BOT["commands/slash/hello"].replace(`"who"`, `"name"`) }).hot).toBe(true);
	});

	test("a change to comments alone replaces nothing", () => {
		expect(plan(BOT, { index: `// Starts it.\n${BOT.index}` })).toEqual({ hot: true, replace: [], add: [] });
	});

	test("a new module comes along", () => {
		expect(plan(BOT, { "lib/extra": `export const N = 1;`, "lib/text": `import { N } from "./extra"; export const greet = () => N;` })).toEqual({
			hot: true, replace: ["lib/text.js"], add: ["lib/extra.js"],
		});
	});

	test("not the file that starts the bot, nor what it calls to start", () => {
		expect(reason(BOT, { index: `${BOT.index} start();` })).toContain("starts the bot");
	});

	test("not a module with something in memory", () => {
		expect(reason(BOT, { "lib/player": BOT["lib/player"].replace(`"b"`, `"c"`) })).toContain("keeps something in memory (songs)");
		for (const kept of [
			"let n = 0; export function next() { return ++n; }",
			"const seen: string[] = []; export function note(s: string) { seen.push(s); }",
			"const known = { a: 1 } as Record<string, number>; export function learn(k: string) { known[k] = 1; }",
			`import { Memo } from "./memo"; export const memo = new Memo();`,
		]) expect(reason({ ...BOT, "lib/kept": kept }, { "lib/kept": `${kept} export const X = 1;` })).toContain("keeps something in memory");
	});

	test("also when only the old version had it", () => {
		const old = "const songs = new Map(); export function add(s: string) { songs.set(s, 1); }";
		expect(reason({ ...BOT, "lib/kept": old }, { "lib/kept": "export function add(s: string) { return s; }" })).toContain("memory");
	});

	test("not one that listens, runs a timer, or defines a class", () => {
		const cases: [string, string][] = [
			[`import { client } from "./c"; export function bind() { client.on("x", () => 1); }`, "listens for events"],
			["export function begin() { setInterval(() => 1, 5); }", "runs a timer"],
			["export class Player { play() { return 1; } }", "defines the class Player"],
			[`process.stdout.write("x"); export const A = 1;`, "does work while it loads"],
			[`export const later = () => import("./text.js");`, "import()"],
		];
		for (const [code, why] of cases) expect(reason({ ...BOT, "lib/it": code }, { "lib/it": `${code} export const B = 2;` })).toContain(why);
	});

	test("errors, answers to a request and a message's buttons are fine", () => {
		for (const code of [
			"export class NotAllowed extends Error {}",
			`export function answer(res: any) { res.on("close", () => 1); }`,
			`export function ask(collector: any) { collector.on("collect", () => 1); }`,
		]) expect(plan({ ...BOT, "lib/it": code }, { "lib/it": `${code} export const B = 2;` }).hot).toBe(true);
	});

	test("one that kept a value from a changed one is run again, after it", () => {
		const bot = { ...BOT, "lib/a": `import { HELLO } from "./text"; export const LOUD = HELLO + "!";` };
		const text = { "lib/text": BOT["lib/text"].replace(`"hi"`, `"hey"`) };
		expect(plan(bot, text)).toEqual({ hot: true, replace: ["lib/text.js", "lib/a.js"], add: [] });
		const stuck = { ...bot, "lib/a": `import { HELLO } from "./text"; const names = new Set<string>(); export const add = () => names.add("x"); export const LOUD = HELLO + "!";` };
		expect(reason(stuck, text)).toContain("lib/a.js uses lib/text.js while it loads, and it keeps something in memory");
	});

	test("not one whose functions another handed to a listener, or got by import()", () => {
		const text = { "lib/text": BOT["lib/text"].replace(`"hi"`, `"hey"`) };
		expect(reason({ ...BOT, "lib/b": `import { greet } from "./text"; import { bus } from "./c"; export function bind() { bus.on("x", greet); }` }, text))
			.toContain("gave one of its functions to a listener");
		expect(reason({ ...BOT, "lib/b": `export const load = () => import("./text.js");` }, text)).toContain("loads it with import()");
	});

	test("state only starts over where someone said it may", () => {
		const [path, [name]] = Object.entries(MAY_START_OVER)[0];
		const code = (more: string) => `const ${name} = new Map(); export function f() { ${name}.set(1, 1); } ${more}`;
		const file = path.replace(/\.js$/, "");
		expect(plan({ [file]: code("") }, { [file]: code("export const X = 1;") }).hot).toBe(true);
		expect(reason({ [file]: code("") }, { [file]: code("const more = new Map(); export const g = () => more.set(1, 1);") })).toContain("(more)");
	});
});

describe("what else in a release needs a restart", () => {
	test("the supervisor, packages, the database and anything unknown", () => {
		expect(outside("scripts/deploy/run.ts")).toContain("supervisor");
		expect(outside("lib/deploy.ts")).toContain("supervisor");
		expect(outside("bun.lock")).toContain("packages");
		expect(outside("prisma/schema.prisma")).not.toBeNull();
		expect(outside("data/wake-keywords.txt")).not.toBeNull();
	});
	test("not docs, tests, texts, or code the compiled files speak for", () => {
		for (const file of ["docs/DEPLOY.md", "README.md", "test/a.test.ts", "data/lang/ja.json", "lib/lyrics.ts", "tools/register.ts"]) {
			expect(outside(file)).toBeNull();
		}
	});
});

describe("replacing modules in a running program", () => {
	/** Loads `live/main.js`, which uses the others as the bot does. */
	function start(files: Record<string, string>) {
		const live = join(root, "live");
		write(live, compile(files));
		const load = createRequire(join(live, "x.js"));
		return { live, main: load("./main.js"), load };
	}
	const from = () => join(root, "new");

	test("callers run the new code without being loaded again", () => {
		const { live, main } = start({
			text: `export const HI = "hi"; export function greet() { return HI; } export const gone = 1;`,
			main: `import * as t from "./text"; import { greet } from "./text"; let calls = 0; export const say = () => greet() + ++calls; export const has = () => "gone" in t;`,
		});
		expect(main.say()).toBe("hi1");
		write(from(), compile({ text: `export const HI = "hey"; export function greet() { return HI; }` }));
		const swap = { live, from: from(), replace: ["text.js"], add: [] };
		// A try leaves the old code.
		expect(swapModules({ ...swap, tryOnly: true })).toEqual(["text.js"]);
		expect(main.say()).toBe("hi2");
		expect(swapModules(swap)).toEqual(["text.js"]);
		expect(main.say()).toBe("hey3");
		// And again on top, as the next release does.
		write(from(), compile({ text: `export function greet() { return "yo"; }` }));
		swapModules(swap);
		expect(main.say()).toBe("yo4");
	});

	test("one that throws puts all of them back", () => {
		const { live, main } = start({
			a: `export const f = () => "a";`, b: `export const f = () => "b";`,
			main: `import { f as a } from "./a"; import { f as b } from "./b"; export const both = () => a() + b();`,
		});
		write(from(), compile({ a: `export const f = () => "A";`, b: `export const f = () => "B"; throw new Error("no");` }));
		expect(() => swapModules({ live, from: from(), replace: ["a.js", "b.js"], add: [] })).toThrow("no");
		expect(main.both()).toBe("ab");
		write(from(), compile({ b: `export const f = () => "B";` }));
		const then = () => {
			expect(main.both()).toBe("AB");
			throw new Error("the API could not be made");
		};
		expect(() => swapModules({ live, from: from(), replace: ["a.js", "b.js"], add: [], then })).toThrow("API");
		expect(main.both()).toBe("ab");
	});

	test("new modules are tried before their files are there, and passed-on exports still work", () => {
		const { live, main, load } = start({
			base: `export const f = () => 1;`,
			pass: `export { f } from "./base"; export const g = () => 1;`,
			main: `import { f, g } from "./pass"; export const sum = () => f() + g();`,
		});
		write(from(), compile({
			base: `export const f = () => 10;`,
			extra: `import { deep } from "./deep"; export const five = () => deep;`,
			deep: `export const deep = 5;`,
			pass: `import { five } from "./extra"; export { f } from "./base"; export const g = () => five();`,
		}));
		const swap = { live, from: from(), replace: ["base.js", "pass.js"], add: ["deep.js", "extra.js"] };
		swapModules({ ...swap, tryOnly: true });
		expect(main.sum()).toBe(2);
		expect(existsSync(join(live, "extra.js"))).toBe(false);
		// The supervisor puts the files in place in between.
		write(live, ["base.js", "extra.js", "deep.js", "pass.js"].map((f) => [f, readFileSync(join(from(), f), "utf8")]));
		swapModules({ ...swap, from: live });
		expect(main.sum()).toBe(15);
		expect(load("./extra.js").five()).toBe(5);
	});

	test("a module never loaded is left to its file", () => {
		const { live } = start({ main: `export const a = 1;` });
		write(from(), compile({ other: `throw new Error("ran");` }));
		expect(swapModules({ live, from: from(), replace: ["other.js"], add: [] })).toEqual([]);
	});
});

describe("whether the bot takes a release in", () => {
	const hot = { basedOn: "a", dir: "/x", replace: [], add: [] };
	const state: DeployState = { applied: { sha: "a", appliedAt: "x" }, pending: { sha: "b", subject: "s", builtAt: "y", hot } };
	test("only the one built for the code in memory", () => {
		expect(hotRelease(state, "a")?.sha).toBe("b");
		expect(hotRelease(state, "z")).toBeNull();
		expect(hotRelease({ ...state, applied: { sha: "z", appliedAt: "x" } }, "a")).toBeNull();
		expect(hotRelease(state, null)).toBeNull();
	});
	test("not one that needs a restart, or an admin", () => {
		expect(hotRelease({ ...state, pending: { ...state.pending!, hot: undefined, restartReason: "r" } }, "a")).toBeNull();
		expect(hotRelease({ ...state, pending: { ...state.pending!, manualReason: "schema" } }, "a")).toBeNull();
	});
});

describe("the files, while the bot runs", () => {
	const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
	const git = (cwd: string, ...args: string[]) => {
		const out = spawnSync("git", args, { cwd, env });
		if (out.status !== 0) throw new Error(String(out.stderr));
		return out.stdout.toString().trim();
	};
	/** A live checkout on one commit and a staging one with the next, both built. */
	function checkouts(change: Record<string, string> = { "lib/text.ts": "new" }, code = BOT["lib/text"].replace(`"hi"`, `"hey"`)) {
		const live = join(root, "live");
		const staging = join(root, "staging");
		mkdirSync(live);
		git(live, "init", "-q", "-b", "main");
		write(live, [[".gitignore", "dist/\nnode_modules/\n"], ["lib/text.ts", "old"], ["rust/a.rs", "1"]]);
		git(live, "add", ".");
		git(live, "commit", "-q", "-m", "one");
		const a = git(live, "rev-parse", "HEAD");
		git(root, "clone", "-q", live, staging);
		write(staging, Object.entries(change));
		git(staging, "add", ".");
		git(staging, "commit", "-q", "-m", "two");
		const b = git(staging, "rev-parse", "HEAD");
		write(join(live, "dist"), compile(BOT));
		write(join(staging, "dist"), compile({ ...BOT, "lib/text": code }));
		write(live, [["node_modules/x", "live"]]);
		return { live, staging, a, b };
	}
	async function staged(change?: Record<string, string>, code?: string) {
		const made = checkouts(change, code);
		const { live, staging, a, b } = made;
		writeDeployState({ applied: { sha: a, appliedAt: "x" } });
		const how = await stageHot(staging, live, a, b);
		writeDeployState({
			applied: { sha: a, appliedAt: "x" },
			native: { sha: "n", dir: "/n", basedOn: a },
			pending: { sha: b, subject: "two", builtAt: "y", ...how },
			hotRequested: { sha: b, at: "z" },
		});
		return { ...made, how };
	}
	const text = (live: string) => readFileSync(join(live, "dist", "lib", "text.js"), "utf8");

	test("a release that fits is built aside, put in place, and rolled back whole", async () => {
		const { live, a, b, how } = await staged();
		expect(how.hot).toEqual({ basedOn: a, dir: join(root, "home", "hot", b), replace: ["lib/text.js"], add: [] });
		expect(readFileSync(join(how.hot!.dir, "lib/text.js"), "utf8")).toContain("hey");

		expect(await applyHot(live)).toBe(b);
		expect(text(live)).toContain("hey");
		expect(git(live, "rev-parse", "HEAD")).toBe(b);
		expect(existsSync(join(live, "dist.next"))).toBe(false);
		const state = readDeployState()!;
		expect(state.applied?.sha).toBe(b);
		expect(state.pending).toBeUndefined();
		expect(state.hotRequested).toBeUndefined();
		// Binaries switched to earlier stay in use.
		expect(state.native?.basedOn).toBe(b);
		expect(readDeployHistory(1)[0]).toMatchObject({ kind: "applied", from: a, detail: "without a restart, 1 module replaced" });

		expect(await rollBack(live)).toBe(true);
		expect(text(live)).toContain(`"hi"`);
		expect(git(live, "rev-parse", "HEAD")).toBe(a);
		expect(readFileSync(join(live, "node_modules/x"), "utf8")).toBe("live");
		expect(readDeployState()?.native?.basedOn).toBe(a);
	});

	test("Rust, packages or code that cannot be replaced need a restart", async () => {
		expect((await staged({ "rust/a.rs": "2" })).how).toEqual({ restartReason: "the Rust code changed" });
	});
	test("so do packages", async () => {
		expect((await staged({ "bun.lock": "2" })).how).toEqual({ restartReason: "the packages changed (bun.lock)" });
	});
	test("it can be turned off", async () => {
		process.env.AMHRA_HOT_UPGRADE = "0";
		expect((await staged()).how).toEqual({ restartReason: "AMHRA_HOT_UPGRADE is 0" });
	});

	test("nothing is touched when the release is no longer the one asked for", async () => {
		const { live, a } = await staged();
		const state = readDeployState()!;
		writeDeployState({ ...state, hotRequested: { sha: "f".repeat(40), at: "z" } });
		expect(await applyHot(live)).toBeNull();
		expect(readDeployState()?.hotRequested).toBeUndefined();
		expect(readDeployState()?.pending?.hot).toBeDefined();
		expect(git(live, "rev-parse", "HEAD")).toBe(a);
	});

	test("a checkout it does not fit leaves the release for a restart", async () => {
		const { live, b } = await staged();
		write(live, [["own.txt", "x"]]);
		git(live, "add", ".");
		git(live, "commit", "-q", "-m", "by hand");
		expect(await applyHot(live)).toBeNull();
		expect(text(live)).toContain(`"hi"`);
		expect(readDeployState()?.pending).toMatchObject({ sha: b, restartReason: expect.stringContaining("could not be put in place") });
		expect(readDeployState()?.pending?.hot).toBeUndefined();
	});
});
