import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provideSetting, readSetting } from "../lib/setting";
import {
	TooLargeToCacheError,
	directStreamLimit,
	markOversized,
	streamsDirect,
} from "../lib/voice/cache";
import { nativeFetch, nativeFetchReady } from "../lib/voice/nativeFetch";

/**
 * DIRECT_STREAM_OVER_MB: a track over the limit is not cached, and is played
 * as a stream instead. The fetcher's side is tested in Rust; this is the bot's
 * side of the contract, with a stand-in fetcher that reports a size.
 */

const saved = { ...readSetting() };
let dir: string;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "amhra-direct-"));
	const fake = join(dir, "fake-fetch");
	// Echoes its arguments into the error, and answers "too large" whenever it
	// was given a limit, the way amhra-fetch does.
	writeFileSync(
		fake,
		`#!/bin/sh
case " $* " in
  *" --max-bytes "*) echo '{"ok":false,"tooLarge":true,"bytes":5000000,"limit":1048576,"error":"too large to cache"}'; exit 1 ;;
  *) echo '{"ok":false,"error":"no limit given"}'; exit 1 ;;
esac
`,
	);
	chmodSync(fake, 0o755);
	provideSetting({ ...saved, NATIVE_FETCH_BIN: fake, DIRECT_STREAM_OVER_MB: 1 });
});

afterAll(() => {
	provideSetting(saved);
	rmSync(dir, { recursive: true, force: true });
});

describe("direct stream limit", () => {
	test("reads MB from the setting, off when 0 or unset", () => {
		expect(directStreamLimit()).toBe(1024 * 1024);
		provideSetting({ ...saved, DIRECT_STREAM_OVER_MB: 0 });
		expect(directStreamLimit()).toBeNull();
		provideSetting({ ...saved, DIRECT_STREAM_OVER_MB: undefined });
		expect(directStreamLimit()).toBeNull();
		provideSetting({ ...saved, NATIVE_FETCH_BIN: join(dir, "fake-fetch"), DIRECT_STREAM_OVER_MB: 1 });
	});

	test("a fetch over the limit is refused and the track is streamed after", async () => {
		const id = "tooBigVid01";
		expect(streamsDirect(id)).toBe(false);
		const error = await nativeFetch(id).catch((e) => e);
		expect(error).toBeInstanceOf(TooLargeToCacheError);
		expect(error.bytes).toBe(5_000_000);
		expect(streamsDirect(id)).toBe(true);

		// Known now, so it is not asked again
		await expect(nativeFetchReady(id)).rejects.toBeInstanceOf(TooLargeToCacheError);
	});

	test("raising the limit past a track's size caches it again", () => {
		markOversized("midSizeV01", 3 * 1024 * 1024);
		expect(streamsDirect("midSizeV01")).toBe(true);
		provideSetting({ ...readSetting(), DIRECT_STREAM_OVER_MB: 10 });
		expect(streamsDirect("midSizeV01")).toBe(false);
		provideSetting({ ...readSetting(), DIRECT_STREAM_OVER_MB: 0 });
		expect(streamsDirect("midSizeV01")).toBe(false);
	});
});
