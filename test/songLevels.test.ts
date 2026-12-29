import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { songLevels } from "../lib/voice/songLevels";

const dir = mkdtempSync(join(tmpdir(), "levels-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Stands in for the Rust program: notes each run, then does `then`. */
function program(name: string, then: string) {
	const path = join(dir, name);
	const runs = `${path}.runs`;
	writeFileSync(path, `#!/bin/sh\necho "$@" >> "${runs}"\n${then}\n`);
	chmodSync(path, 0o755);
	return {
		binary: { available: () => true, path: () => path } as unknown as Parameters<typeof songLevels>[4],
		runs: () => (existsSync(runs) ? readFileSync(runs, "utf8").trim().split("\n").length : 0),
	};
}

function song(id: string) {
	writeFileSync(join(dir, `${id}.music`), "x".repeat(2000));
	return id;
}

test("a part is worked out once and kept", async () => {
	const { binary, runs } = program("good", "printf abc");
	const id = song("levelsgood0");
	expect((await songLevels(id, 0, 200, dir, binary))?.toString()).toBe("abc");
	await songLevels(id, 0, 200, dir, binary);
	expect(runs()).toBe(1);
});

test("a part past the song's end is empty without a run", async () => {
	const { binary, runs } = program("past", "printf abc");
	const id = song("levelspast0");
	expect((await songLevels(id, 1, 200, dir, binary))?.length).toBe(0);
	expect(runs()).toBe(0);
	// Its length is not known
	expect((await songLevels(id, 1, 0, dir, binary))?.toString()).toBe("abc");
});

test("what failed is not tried again at once", async () => {
	const { binary, runs } = program("bad", "exit 1");
	const id = song("levelsbad00");
	expect(await songLevels(id, 0, 200, dir, binary)).toBeNull();
	expect(await songLevels(id, 0, 200, dir, binary)).toBeNull();
	expect(runs()).toBe(1);
});
