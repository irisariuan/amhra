import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomAudioPlayer } from "../lib/custom";
import { provideSetting, readSetting } from "../lib/setting";
import {
	TooLargeToCacheError,
	directStreamLimit,
	markOversized,
	oversizedBytes,
	streamsDirect,
} from "../lib/voice/cache";
import { nativeFetch, nativeFetchingIds, nativeFetchReady } from "../lib/voice/nativeFetch";
import { streamTrack } from "../lib/voice/native";
import { prefetch } from "../lib/voice/stream";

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

describe("a track found too large", () => {
	test("is still streamed after the limit is raised, while it has no cache file", () => {
		const id = "raisedLim01";
		provideSetting({ ...readSetting(), DIRECT_STREAM_OVER_MB: 1 });
		markOversized(id, 3 * 1024 * 1024);
		expect(streamTrack(id)).toBe(true);
		// Raised between the refused fetch and the play: nothing was written,
		// so the sidecar must not be sent to read the cache.
		provideSetting({ ...readSetting(), DIRECT_STREAM_OVER_MB: 10 });
		expect(streamTrack(id)).toBe(true);
		provideSetting({ ...readSetting(), DIRECT_STREAM_OVER_MB: 1 });
	});

	test("follows the new download once one is allowed, instead of streaming a second copy", async () => {
		const id = "clearedLim1";
		provideSetting({ ...readSetting(), DIRECT_STREAM_OVER_MB: 1 });
		markOversized(id, 3 * 1024 * 1024);
		expect(streamTrack(id)).toBe(true);
		// Limit cleared: the fetch goes ahead (the stand-in then fails, which
		// does not matter here), so the marker must not keep the track streamed.
		provideSetting({ ...readSetting(), DIRECT_STREAM_OVER_MB: 0 });
		await nativeFetchReady(id).catch(() => {});
		expect(oversizedBytes(id)).toBeNull();
		expect(streamTrack(id)).toBe(false);
		provideSetting({ ...readSetting(), DIRECT_STREAM_OVER_MB: 1 });
	});

	test("a background yt-dlp prefetch over the limit stops the download", async () => {
		const cwd = process.cwd();
		const path = process.env.PATH;
		const work = mkdtempSync(join(tmpdir(), "amhra-prefetch-"));
		mkdirSync(join(work, "cache"));
		mkdirSync(join(work, "bin"));
		// The bot logs relative to its working directory.
		mkdirSync(join(work, "data", "log"), { recursive: true });
		// Sends 3 MB, then hangs as if the rest of a long track were coming.
		// exec, so the signal reaches the process holding stdout open.
		writeFileSync(
			join(work, "bin", "yt-dlp"),
			"#!/bin/sh\nhead -c 3145728 /dev/zero\nexec sleep 30\n",
		);
		chmodSync(join(work, "bin", "yt-dlp"), 0o755);
		try {
			process.chdir(work);
			process.env.PATH = `${join(work, "bin")}:${path}`;
			provideSetting({
				...readSetting(),
				USE_NATIVE_FETCH: false,
				USE_RUST_VOICE: false,
				DIRECT_STREAM_OVER_MB: 1,
			});
			const id = "bgTooBig001";
			const started = Date.now();
			const result = await prefetch(`https://www.youtube.com/watch?v=${id}`, false, true);
			expect(result).toBeDefined();
			await new Promise<void>((resolve) => {
				if (result!.rawOutputStream.closed) return resolve();
				result!.rawOutputStream.once("close", () => resolve());
			});
			expect(Date.now() - started).toBeLessThan(10_000);
			expect(streamsDirect(id)).toBe(true);
		} finally {
			process.chdir(cwd);
			process.env.PATH = path;
			provideSetting({ ...readSetting(), NATIVE_FETCH_BIN: join(dir, "fake-fetch"), DIRECT_STREAM_OVER_MB: 1 });
			rmSync(work, { recursive: true, force: true });
		}
	}, 15_000);
});

describe("the yt-dlp fallback's size limit", () => {
	let fake: string;
	beforeAll(() => {
		fake = join(dir, "fake-fetch-bg");
		// Reports whether it was started as a background prefetch and, if so,
		// what arrived on stdin: amhra-fetch lifts its fallback limit on "play".
		writeFileSync(
			fake,
			`#!/bin/sh
case " $* " in
  *" --background "*) read -r line; echo "{\\"ok\\":false,\\"error\\":\\"background:$line\\"}"; exit 1 ;;
  *) echo '{"ok":false,"error":"playback"}'; exit 1 ;;
esac
`,
		);
		chmodSync(fake, 0o755);
	});

	test("is not applied to a fetch for playback", async () => {
		provideSetting({ ...readSetting(), NATIVE_FETCH_BIN: fake, DIRECT_STREAM_OVER_MB: 1 });
		try {
			const error = await nativeFetch("playFetch01").catch((e) => e);
			expect(String(error)).toContain("playback");
		} finally {
			provideSetting({ ...readSetting(), NATIVE_FETCH_BIN: join(dir, "fake-fetch") });
		}
	});

	test("is lifted when playback joins a background prefetch", async () => {
		provideSetting({ ...readSetting(), NATIVE_FETCH_BIN: fake, DIRECT_STREAM_OVER_MB: 1 });
		try {
			const id = "joinedBg001";
			const background = nativeFetch(id, false, true);
			// The play shares the running process and tells it a player follows.
			const joined = nativeFetch(id);
			expect(joined).toBe(background);
			const error = await joined.catch((e) => e);
			expect(String(error)).toContain("background:play");
		} finally {
			provideSetting({ ...readSetting(), NATIVE_FETCH_BIN: join(dir, "fake-fetch") });
		}
	});
});

test("the song after the one starting is fetched, though nothing played when it was queued", async () => {
	const previous = readSetting();
	const fake = join(dir, "slow-fetch");
	writeFileSync(fake, "#!/bin/sh\nexec sleep 5\n", { mode: 0o755 });
	provideSetting({ ...previous, USE_NATIVE_FETCH: true, NATIVE_FETCH_BIN: fake, USE_YOUTUBE_DL: true });
	const [first, next, later] = ["startNow001", "comesNext01", "afterThat01"];
	const urlOf = (id: string) => `https://www.youtube.com/watch?v=${id}`;
	const player = new CustomAudioPlayer("prefetch-next");
	try {
		player.bulkAddToQueue([next, later].map(urlOf));
		expect(nativeFetchingIds()).not.toContain(next);
		player.playResource({ url: urlOf(first), title: "", videoId: first } as Parameters<typeof player.playResource>[0]);
		expect(nativeFetchingIds()).toContain(next);
		expect(nativeFetchingIds()).not.toContain(later);
	} finally {
		player.cleanStop();
		provideSetting(previous);
	}
});

test("a leading dash reaches older fetchers as a watch URL", async () => {
	const previous = readSetting();
	const fake = join(dir, "echo-input");
	writeFileSync(fake, `#!/bin/sh
printf '{"ok":false,"error":"%s"}\\n' "$1"
exit 1
`, { mode: 0o755 });
	provideSetting({ ...previous, NATIVE_FETCH_BIN: fake });
	try {
		await expect(nativeFetch("-ZA9EqbHzbE")).rejects.toThrow(
			"https://www.youtube.com/watch?v=-ZA9EqbHzbE",
		);
	} finally {
		provideSetting(previous);
	}
});
