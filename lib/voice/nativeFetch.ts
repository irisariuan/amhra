import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { logger } from "../log/logger";
import { readSetting } from "../setting";
import { browserFetch, stopBrowser, useBrowserFetch } from "./browserFetch";
import {
	TooLargeToCacheError,
	cacheDir,
	clearOversized,
	directStreamLimit,
	isCached,
	markOversized,
	musicPath,
	oversizedBytes,
	tempMusicPath,
} from "./cache";
import { jsRuntimes } from "./jsRuntime";
import { nativeBinary } from "./nativeBinary";
import { proxyList } from "./proxyStore";
import { stageOf, type FetchStage } from "./stallPlan";

const log = logger("download");

/**
 * Downloads through the Rust fetcher (`rust/amhra-fetch`) instead of yt-dlp.
 *
 * The two differ in more than language. yt-dlp is piped: its stdout *is* the
 * audio, so the process, the file and the playing stream are one lifetime, and
 * a copy of every track is kept in memory to serve a second listener. The Rust
 * fetcher only writes files — `<id>.temp.music` while downloading, renamed to
 * `<id>.music` when whole, plus an `<id>.idx` seek index — and playback reads
 * them back with the follow-mode reader that already exists. Nothing is
 * buffered twice, and a download nobody is listening to costs no memory at all.
 *
 * It also downloads in ranges. An unranged YouTube GET is throttled to roughly
 * playback speed; the same file fetched as ranges arrives about a hundred times
 * faster.
 */

/** Enough of the file on disk that a reader will not immediately hit EOF */
const READY_BYTES = 32 * 1024;
/** How often the temp file is checked while waiting for those first bytes */
const POLL_INTERVAL_MS = 20;
/**
 * Give up waiting for first bytes; the download itself keeps going. The way
 * through the web page can be held back by YouTube for 45 s before it gives up.
 */
const READY_TIMEOUT_MS = 60_000;

export interface NativeFetchResult {
	videoId: string;
	path: string;
	index: string | null;
	title: string | null;
	bytes: number;
	frames: number;
	durationMs: number;
	itag: number | null;
	source: "cache" | "innertube" | "yt-dlp" | "browser";
	profile: string | null;
	elapsedMs: number;
	fallbackReason: string | null;
}

interface InFlight {
	/** Resolves when the download finishes and the file is renamed into place */
	promise: Promise<NativeFetchResult>;
	kill(): void;
	/** A queue-ahead prefetch no player has joined yet */
	background: boolean;
	/** Being played in a browser, which takes longer to give its first bytes */
	browser: boolean;
	/** What it is busy with, by the last line it printed */
	stage: FetchStage;
	/** Tell a background fetch a player now follows its file */
	join(): void;
}

const inFlight = new Map<string, InFlight>();
/** Shutting down, so a killed download is not one to try another way */
let stopping = false;

export const nativeFetchBin = nativeBinary(
	(setting) => setting.USE_NATIVE_FETCH,
	(setting) => setting.NATIVE_FETCH_BIN,
	"amhra-fetch",
);

/** The tracks being downloaded right now */
export function nativeFetchingIds() {
	return [...inFlight.keys()];
}

/** What the download of a track is busy with, or null when there is none */
export function nativeFetchStage(id: string): FetchStage | null {
	const entry = inFlight.get(id);
	if (!entry) return null;
	return entry.browser ? "browser" : entry.stage;
}

/** Cancel every running download, for shutdown */
export function killNativeFetches() {
	stopping = true;
	stopBrowser();
	for (const [id, entry] of inFlight) {
		log.debug(`Killing native fetch: ${id}`);
		entry.kill();
	}
}

/**
 * Start (or join) a download of `id`.
 *
 * Concurrent callers share one process: the second `play` of a track already
 * being fetched waits on the first rather than downloading it twice.
 *
 * `background` is a queue-ahead prefetch nobody plays yet. Only that kind lets
 * the yt-dlp fallback stop past the size limit: playback follows the partial
 * file, so stopping a download it reads would cut the track off partway. A
 * player joining a background fetch lifts the limit for it.
 */
export function nativeFetch(
	id: string,
	force = false,
	background = false,
): Promise<NativeFetchResult> {
	const existing = inFlight.get(id);
	// Even a forced play waits on the running fetch's claim, and takes what it
	// leaves, so that fetch must not be stopped either.
	if (existing && !background) existing.join();
	if (existing && !force) return existing.promise;

	const binary = nativeFetchBin.path();
	// A bare ID can start with a dash or even match a flag. The URL also
	// works with older fetcher binaries that reject any leading dash.
	const input = id.startsWith("-") ? `https://www.youtube.com/watch?v=${id}` : id;
	const args = [input, "--cache-dir", cacheDir()];
	if (force) args.push("--force");
	// Over this, the fetcher checks the size and stops before downloading, so
	// the track can be streamed instead of filling the cache.
	const limit = directStreamLimit();
	if (limit !== null) args.push("--max-bytes", String(limit));
	// Only matters with a size limit, and an older binary without the flag
	// would refuse to run, so it is sent only when a limit is set.
	if (background && limit !== null) args.push("--background");
	// The client ladder is compiled into the binary, so a client YouTube
	// retires would otherwise need a rebuild to replace. Handing the fetcher an
	// operator file when one exists makes that a JSON edit and a restart, which
	// is the difference between fixing playback now and waiting on a release.
	const clients = `${process.cwd()}/data/youtube-clients.json`;
	if (existsSync(clients)) args.push("--profiles", clients);

	log.debug(`Native fetch: ${id}`);
	// stdin is how a background fetch hears that a player joined it; any
	// other fetch has nothing to hear, so it is closed straight away.
	const child = spawn(binary, args, {
		stdio: ["pipe", "pipe", "pipe"],
		// The runtimes are for its yt-dlp fallback. In the environment, not
		// flags: an older binary would refuse to run with a flag it does not
		// know, and anyone on the machine could read the proxies' logins.
		env: {
			...process.env,
			YTDLP_JS_RUNTIMES: jsRuntimes().join("\n"),
			YOUTUBE_PROXIES: proxyList(),
		},
	});
	// Writing `play` after the fetcher has exited is harmless; don't let the
	// broken pipe surface as an error.
	child.stdin.on("error", () => {});
	if (!background) child.stdin.end();

	let stdout = "";
	let stderr = "";
	/** The last lines of it, for when it stops without a result to say why. */
	let last: string[] = [];
	child.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
		// Progress lines are logged as they arrive rather than kept, so a long
		// download does not sit on a growing string.
		const lines = stderr.split("\n");
		stderr = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.trim()) continue;
			log.debug(`amhra-fetch ${id}: ${line.trim()}`);
			entry.stage = stageOf(line.trim()) ?? entry.stage;
			last = [...last, line.trim()].slice(-20);
		}
	});

	const fetched = new Promise<NativeFetchResult>((resolve, reject) => {
		child.on("error", (error) => {
			log.error(`Failed to run ${binary}`, { error });
			reject(error);
		});
		child.on("close", (code) => {
			// The last line of stdout is the result object; anything before it
			// is not ours to interpret.
			const line = stdout.trim().split("\n").at(-1) ?? "";
			let parsed:
				| (NativeFetchResult & {
						ok: boolean;
						error?: string;
						tooLarge?: boolean;
						limit?: number;
				  })
				| null = null;
			try {
				parsed = JSON.parse(line);
			} catch {
				parsed = null;
			}

			if (parsed?.tooLarge && typeof parsed.bytes === "number") {
				markOversized(id, parsed.bytes);
				log.info(`${id} is over the size limit (${Math.round(parsed.bytes / 1024 / 1024)} MB); it will be streamed instead of cached`);
				return reject(
					new TooLargeToCacheError(id, parsed.bytes, parsed.limit ?? limit ?? 0),
				);
			}

			if (code !== 0 || !parsed?.ok) {
				const reason =
					parsed?.error ?? (stderr.trim() || `exit code ${code}`);
				log.error(`Download of ${id} failed: ${reason}`, parsed?.error ? {} : { detail: last.join("\n").slice(-3000) });
				return reject(new Error(`amhra-fetch failed for ${id}: ${reason}`));
			}

			log.info(`Downloaded ${id} in ${(parsed.elapsedMs / 1000).toFixed(1)} s`, { detail: `Source: ${parsed.source}` });
			if (parsed.fallbackReason) {
				log.warn(`Used yt-dlp for ${id}: ${parsed.fallbackReason}`);
			}
			resolve(parsed);
		});
	});

	const promise = fetched.catch((error: Error) => {
		// Too large is an answer, not a failure: the song is streamed instead.
		if (stopping || !useBrowserFetch() || error instanceof TooLargeToCacheError) throw error;
		entry.browser = true;
		return fetchInBrowser(id, error.message);
	});

	// Failures are reported by whoever awaits the promise; this keeps an
	// unawaited prefetch from surfacing as an unhandled rejection.
	promise.catch(() => {});
	// `finally` hands back a promise of its own that rejects with the same
	// error; a too-large track now makes that routine, so it is handled too.
	promise
		.finally(() => {
			if (inFlight.get(id)?.promise === promise) inFlight.delete(id);
		})
		.catch(() => {});

	const entry: InFlight = {
		promise,
		kill: () => child.kill("SIGTERM"),
		background,
		browser: false,
		stage: "asking",
		join() {
			if (!entry.background) return;
			entry.background = false;
			log.debug(`Native fetch: a player joined the prefetch of ${id}`);
			child.stdin.end("play\n");
		},
	};
	inFlight.set(id, entry);
	return promise;
}

/**
 * The last way to get a track: play it in a signed-out browser.
 *
 * The size limit is not applied. Over it a track is streamed instead, and that
 * asks YouTube in the same way that was just refused.
 */
async function fetchInBrowser(id: string, fallbackReason: string): Promise<NativeFetchResult> {
	log.info(`Trying ${id} in a browser`);
	const started = Date.now();
	try {
		const { title, bytes, durationMs } = await browserFetch(id);
		const elapsedMs = Date.now() - started;
		log.info(`Downloaded ${id} in ${(elapsedMs / 1000).toFixed(1)} s`, { detail: "Source: browser" });
		return {
			videoId: id, path: musicPath(id), index: null, title, bytes, frames: 0, durationMs,
			itag: null, source: "browser", profile: null, elapsedMs, fallbackReason,
		};
	} catch (error) {
		log.error(`The browser could not download ${id} either`, { error });
		throw new Error(`${fallbackReason}; in a browser: ${(error as Error).message}`);
	}
}

/**
 * Start a download and return once there is enough on disk to start playing.
 *
 * Playback follows the partial file, so waiting for the whole track would add
 * seconds of silence for no reason. Waiting for nothing at all would hand the
 * reader an empty file.
 */
export async function nativeFetchReady(
	id: string,
	force = false,
): Promise<NativeFetchResult | null> {
	if (!force && isCached(id)) return null;
	// Already known to be too big: asking again would only repeat the check.
	const known = oversizedBytes(id);
	const limit = directStreamLimit();
	if (known !== null && limit !== null && known > limit) {
		throw new TooLargeToCacheError(id, known, limit);
	}
	// Allowed to proceed: drop a stale marker so playback follows this download.
	if (known !== null) clearOversized(id);

	const promise = nativeFetch(id, force);
	const temp = tempMusicPath(id);
	const deadline = Date.now() + READY_TIMEOUT_MS;

	for (;;) {
		const size = await stat(temp)
			.then((info) => info.size)
			.catch(() => 0);
		if (size >= READY_BYTES) return null;

		// A finished or failed download settles the question either way: the
		// file is complete, or the promise rejects and the caller hears why.
		const settled = await Promise.race([
			promise.then(
				(result) => ({ result }),
				(error: Error) => ({ error }),
			),
			new Promise<null>((resolve) =>
				setTimeout(() => resolve(null), POLL_INTERVAL_MS),
			),
		]);
		if (settled && "error" in settled) throw settled.error;
		if (settled && "result" in settled) return settled.result;

		// The browser has limits of its own, and nothing to play before then.
		if (Date.now() > deadline && !inFlight.get(id)?.browser) {
			log.warn(`No data for ${id} after ${READY_TIMEOUT_MS / 1000} s; starting anyway`);
			return null;
		}
	}
}
