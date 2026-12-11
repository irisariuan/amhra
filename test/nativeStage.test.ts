import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { activeNative, stagedNative } from "../lib/deploy";
import { nativeFits } from "../scripts/deploy/stage";

/**
 * Which releases' Rust binaries the bot may switch to without a restart, and
 * when a switch made earlier still counts.
 */

let root: string;
const env = {
	...process.env,
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@t",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@t",
};
function git(...args: string[]) {
	const out = spawnSync("git", args, { cwd: root, env });
	if (out.status !== 0) throw new Error(String(out.stderr));
	return out.stdout.toString().trim();
}
function commit(files: Record<string, string>) {
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), text);
		git("add", file);
	}
	git("commit", "-q", "-m", "x");
	return git("rev-parse", "HEAD");
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "amhra-native-"));
	git("init", "-q");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("a release's Rust binaries fit the running code", () => {
	test("when only Rust changed", async () => {
		const a = commit({ "rust/amhra-voice/src/lib.rs": "1", "lib/a.ts": "1" });
		const b = commit({ "rust/amhra-voice/src/lib.rs": "2" });
		expect(await nativeFits(root, a, b)).toBe(true);
	});
	test("not when TypeScript changed beside Rust, even with the protocol the same", async () => {
		// The old code would drive a new amhra-fetch it was not written for.
		const a = commit({ "rust/amhra-voice/src/lib.rs": "1", "lib/a.ts": "1" });
		const b = commit({ "rust/amhra-voice/src/lib.rs": "2", "lib/a.ts": "2" });
		expect(await nativeFits(root, a, b)).toBe(false);
	});
	test("not when the protocol changed", async () => {
		const a = commit({ "rust/amhra-sidecar/src/protocol.rs": "1" });
		const b = commit({ "rust/amhra-sidecar/src/protocol.rs": "2" });
		expect(await nativeFits(root, a, b)).toBe(false);
	});
	test("not when its generated bindings changed", async () => {
		const a = commit({ "rust/amhra-sidecar/bindings/protocol.d.ts": "1" });
		const b = commit({ "rust/amhra-sidecar/bindings/protocol.d.ts": "2" });
		expect(await nativeFits(root, a, b)).toBe(false);
	});
	test("not when Rust did not change at all: nothing to switch to", async () => {
		const a = commit({ "lib/a.ts": "1" });
		const b = commit({ "lib/a.ts": "2" });
		expect(await nativeFits(root, a, b)).toBe(false);
	});
	test("not when what runs now is unknown", async () => {
		const b = commit({ "rust/x.rs": "1" });
		expect(await nativeFits(root, null, b)).toBe(false);
		expect(await nativeFits(root, "f".repeat(40), b)).toBe(false);
	});
});

describe("a switched build only counts for the code it was made for", () => {
	const build = (sha: string, basedOn: string) => ({ sha, dir: `/n/${sha}`, basedOn });
	test("used while that code runs", () => {
		expect(activeNative({ applied: { sha: "a", appliedAt: "" }, native: build("b", "a") })?.sha).toBe("b");
	});
	test("dropped once a full upgrade moved the code on", () => {
		expect(activeNative({ applied: { sha: "c", appliedAt: "" }, native: build("b", "a") })).toBeNull();
	});
	test("a staged build is offered once, and not when already in use", () => {
		const applied = { sha: "a", appliedAt: "" };
		expect(stagedNative({ applied, nativeStaged: build("b", "a") })?.sha).toBe("b");
		expect(stagedNative({ applied, nativeStaged: build("b", "a"), native: build("b", "a") })).toBeNull();
		expect(stagedNative({ applied: { sha: "c", appliedAt: "" }, nativeStaged: build("b", "a") })).toBeNull();
	});
});
