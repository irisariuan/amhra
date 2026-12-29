import { spawn } from "node:child_process";
import {
	createReadStream,
	createWriteStream,
	existsSync,
} from "node:fs";
import {
	open,
	rename,
	stat,
	unlink,
	type FileHandle,
} from "node:fs/promises";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getYouTubeVideoId } from "../youtube";
import { logger } from "../log/logger";
import {
	TooLargeToCacheError,
	clearOversized,
	directStreamLimit,
	dropCached,
	isCached,
	markOversized,
	oversizedBytes,
	streamsDirect,
	markUsed,
	migrateLastUsedRecord,
	musicPath,
	reviewCaches,
	tempMusicPath,
} from "./cache";
import { jsRuntimeArgs } from "./jsRuntime";
import { CHANNELS, SAMPLE_RATE } from "./opus";
import {
	killNativeFetches,
	nativeFetchingIds,
	nativeFetch,
	nativeFetchBin,
	nativeFetchReady,
} from "./nativeFetch";
import { nativeNoCache, nativeVoiceActive } from "./native";
import { stopIntentServer } from "./intentServer";
import { stopSidecar } from "./sidecar";
import { stopFleet } from "../fleet/fleet";
import { runYtdlp } from "./ytdlpProcess";

const log = logger("download");

// Nothing is downloading yet, so this also clears what a run that did not shut
// down cleanly left behind
migrateLastUsedRecord()
	.then(() => reviewCaches())
	.catch(() => {});

interface YtDlpStream {
	rawStream?: Readable;
	promise: Promise<void>;
	data: (string | Buffer)[];
	/** A player has started reading this download */
	joined?: boolean;
}

const streams = new Map<string, YtDlpStream>();

/** Every track with a download behind it, which a cache review must leave alone */
export function activeIds() {
	return [...streams.keys(), ...nativeFetchingIds()];
}

/**
 * Whether downloads go through the Rust fetcher.
 *
 * Checked per call rather than once at import: the setting is reloadable, and a
 * missing binary must not take the bot down — it falls back to yt-dlp and says
 * so, once.
 */
let warnedAboutMissingBinary = false;
function useNativeFetch() {
	if (!nativeFetchBin.enabled()) return false;
	if (nativeFetchBin.available()) return true;
	if (!warnedAboutMissingBinary) {
		warnedAboutMissingBinary = true;
		log.warn("USE_NATIVE_FETCH is on but amhra-fetch is not built; run `bun run build:rust`. Using yt-dlp.");
	}
	return false;
}

export async function closeAllStreams() {
	log.debug("Closing all streams");
	killNativeFetches();
	// The sidecar is a child process: without this it survives the bot and
	// keeps holding its voice connections open.
	stopSidecar();
	// The helpers' process too, which takes their sidecars down with it.
	stopFleet();
	// Started detached, so it too would outlive the bot.
	stopIntentServer();
	for (const [id, stream] of streams) {
		if (stream.rawStream?.destroyed) continue;
		log.debug(`Killing stream: ${id}`);
		stream.rawStream?.destroy(new Error("Force stream closed"));
		if (existsSync(tempMusicPath(id))) {
			log.debug(`Deleting temp file: ${id}`);
			await unlink(tempMusicPath(id)).catch(
				() => {},
			);
		}
		log.debug(`Stream finished: ${id}`);
	}
	log.debug("All streams closed");
}

process.on("beforeExit", async (code) => {
	if (code === 64) return;
	log.info("Shutting down");
	await closeAllStreams();
	process.exit(64);
});
// SIGTERM is what launchd and systemd send to stop the bot.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, async () => {
		log.info("Shutting down");
		await closeAllStreams();
		process.exit(64);
	});
}

/**
 * Return the streams from yt-dlp, pre-streamed to file
 * Used for prefetching earlier or get the prefetching/fetched stream
 *
 * `background` is a queue-ahead prefetch whose stream nobody reads: if it turns
 * out too large to cache before a player joins it, the download is stopped.
 */
export async function prefetch(url: string, force = false, background = false) {
	const id = getYouTubeVideoId(url);
	if (!id) throw new Error(`Invalid YouTube video URL: ${url}`);
	const processedUrl = `https://www.youtube.com/watch?v=${id}`;
	if (
		(isCached(id) || streams.has(id)) &&
		!force
	) {
		log.debug(`Cache hit: ${id}, skipping prefetch`);
		return;
	}

	// With caching off, the sidecar downloads each track when it is armed or
	// played; filling the cache ahead of it would be the one thing asked not
	// to happen.
	if (nativeVoiceActive() && nativeNoCache()) return;
	// Too large to cache: it is streamed when it plays, and not before.
	if (streamsDirect(id) && !force) return;

	// The native fetcher owns its own de-duplication and writes straight to the
	// cache, so a prefetch is only a nudge: nothing here holds the audio.
	if (useNativeFetch()) {
		nativeFetch(id, force, background).then(
			() => markUsed(id).then(() => reviewCaches(activeIds())),
			() => {},
		);
		return;
	}

	const args = [
		processedUrl,
		"--format",
		"bestaudio",
		"-q",
		"--no-playlist",
		"--force-ipv4",
		...jsRuntimeArgs(),
		"-o",
		"-",
	];

	log.debug(`Downloading ${id}`, { detail: `yt-dlp ${args.join(" ")}` });
	const ytdlp = runYtdlp(args);
	const rawOutputStream = ytdlp.stdout;
	const copiedStream = copyStreamSafe("prefetch", rawOutputStream);
	const writeStream = createWriteStream(
		tempMusicPath(id),
	);
	
	// Collect data chunks for in-memory caching
	const data: (string | Buffer)[] = [];
	rawOutputStream.pipe(writeStream);
	// yt-dlp does not say how big the file is before it sends it, so the
	// cache limit is applied as the bytes arrive: past it, the copy on disk and
	// in memory are dropped and the track carries on playing as a plain stream.
	const limit = directStreamLimit();
	let received = 0;
	let uncached = false;
	rawOutputStream.on("data", (chunk: Buffer) => {
		if (uncached) return;
		received += chunk.length;
		if (limit !== null && received > limit) {
			uncached = true;
			log.info(`${id} is over the size limit (${Math.round(limit / 1024 / 1024)} MB); it will be streamed instead of cached`);
			markOversized(id, received);
			rawOutputStream.unpipe(writeStream);
			writeStream.end();
			data.length = 0;
			// Later plays start their own stream rather than joining this one,
			// which no longer has the start of the track to hand them.
			const entry = streams.get(id);
			if (entry?.rawStream === rawOutputStream) streams.delete(id);
			// Nobody is listening, and the play streams it afresh anyway: the
			// rest would only be held in memory until yt-dlp finished.
			if (background && !entry?.joined) {
				log.debug(`Stopping the prefetch of ${id}: nobody is playing it`);
				ytdlp.stop();
			}
			return;
		}
		data.push(chunk);
	});
	
	// Handle errors and completion
	const promise = new Promise<void>((resolve, err) => {
		const errorHandler = async (error: NodeJS.ErrnoException) => {
			rawOutputStream.destroy();
			writeStream.destroy();
			log.error(`Download of ${id} failed; deleting what came`, { error });
			streams.delete(id);
			if (existsSync(tempMusicPath(id))) {
				await unlink(tempMusicPath(id)).catch(
					() => {},
				);
			}

			if (isCached(id)) {
				await dropCached(id);
			}
			await reviewCaches(activeIds());
			err(error);
		};
		writeStream.on("close", async () => {
			if (uncached) {
				await unlink(tempMusicPath(id)).catch(() => {});
				return resolve();
			}
			streams.delete(id);
			const temp = tempMusicPath(id);
			if (!existsSync(temp)) {
				log.debug(`Temp file not found: ${id}`);
				await reviewCaches(activeIds());
				return resolve();
			}

			// stdout closing only means yt-dlp stopped writing, not that it
			// succeeded. Without this a failed download (403, geo-block, a dead
			// video) is renamed into the cache as a valid entry, and every later
			// play of that id is served an empty file instead of retrying.
			const code = await ytdlp.exitCode;
			const written = await stat(temp)
				.then((info) => info.size)
				.catch(() => 0);
			if (code !== 0 || written === 0) {
				log.error(`Download of ${id} failed (exit ${code}, ${written} bytes)${
						ytdlp.reason() ? `: ${ytdlp.reason()}` : ""
					}`);
				await unlink(temp).catch(() => {});
				await reviewCaches(activeIds());
				return err(
					new Error(`yt-dlp failed for ${id} (exit ${code})`),
				);
			}

			log.info(`Downloaded ${id} (${(written / 1024 / 1024).toFixed(1)} MB)`);
			await rename(temp, musicPath(id));
			await markUsed(id);
			await reviewCaches(activeIds());
			resolve();
		});

		rawOutputStream.on("error", errorHandler);
		writeStream.on("error", errorHandler);
	});

	// Nothing awaits this: callers are handed the stream, not the completion.
	// The failure is already logged where it happens, so mark it handled rather
	// than letting it resurface as an unhandled rejection.
	promise.catch(() => {});

	streams.set(id, {
		rawStream: rawOutputStream,
		promise,
		data,
	});
	
	// Wait for the first data chunk to ensure the stream is active. A download
	// that fails before writing anything never emits one, so end/error/exit have
	// to release this too or the caller waits forever.
	await new Promise<void>((resolve) => {
		rawOutputStream.once("data", resolve);
		rawOutputStream.once("end", resolve);
		rawOutputStream.once("error", resolve);
		rawOutputStream.once("close", resolve);
	});

	return {
		rawOutputStream,
		copiedStream,
		/** Settles once the file is in the cache, or the download failed */
		done: promise,
	};
}

/**
 * Download a cached track again, in place of the copy on disk, and wait for it.
 * The old copy stays until the new one is whole, so a refused download costs
 * nothing. Only a yt-dlp pipe that breaks midway takes the old copy with it.
 *
 * `off` when nothing is cached at the moment, `too-large` when the track is
 * over the size limit now. Not for a track that is downloading or playing.
 */
export async function refetch(id: string): Promise<"done" | "off" | "too-large"> {
	if (nativeVoiceActive() && nativeNoCache()) return "off";
	// Whatever it was before, this download finds out
	clearOversized(id);
	try {
		if (useNativeFetch()) {
			await nativeFetch(id, true, true);
			await markUsed(id);
			await reviewCaches(activeIds());
		} else {
			const started = await prefetch(`https://www.youtube.com/watch?v=${id}`, true, true);
			await started?.done;
		}
	} catch (error) {
		if (!(error instanceof TooLargeToCacheError)) throw error;
	}
	return oversizedBytes(id) === null ? "done" : "too-large";
}

/** First element of any Matroska/WebM file */
const EBML_MAGIC = 0x1a45dfa3;

/**
 * Open the on-disk copy of a track, whichever name it currently has.
 *
 * Resolved on every call rather than cached: a download completing renames
 * `.temp.music` to `.music`, so a path captured earlier can vanish. Seeking
 * backwards into a partial file is safe, because anything already played has
 * by definition already been written.
 */
export function openCacheStream(id: string, follow = false): Readable | null {
	const done = musicPath(id);
	// A finished download is a plain file; nothing can be appended to it
	if (existsSync(done)) return createReadStream(done);

	const partial = tempMusicPath(id);
	if (!existsSync(partial)) return null;
	if (!follow) return createReadStream(partial);
	return new TailFileStream(partial);
}

/** How often a tailed file is re-checked for new bytes */
const TAIL_POLL_MS = 100;
/** Give up on a partial file that stops growing for this long */
const TAIL_IDLE_MS = 30_000;

/**
 * Reads a file that is still being written, blocking at the end instead of
 * reporting EOF.
 *
 * This is what makes a livestream work: the download never finishes, so the
 * cache file is the only complete record of it and playback has to follow the
 * writer rather than race it to the end.
 *
 * The descriptor is opened once and kept, so the `.temp.music` to `.music`
 * rename at the end of a download does not interrupt reading. Whether more is
 * coming is decided from the descriptor's own size, never from the path, so a
 * write landing between a read and the rename cannot be lost.
 */
class TailFileStream extends Readable {
	private handle: FileHandle | null = null;
	private offset = 0;
	private idle = 0;
	private busy = false;

	constructor(private readonly path: string) {
		super();
	}

	async _read(size: number) {
		// _read can fire again while the previous await chain is still running
		if (this.busy) return;
		this.busy = true;
		try {
			if (!this.handle) this.handle = await open(this.path, "r");
			const buffer = Buffer.allocUnsafe(Math.max(size, 64 * 1024));
			for (;;) {
				if (this.destroyed) return;
				const { size: current } = await this.handle.stat();
				if (this.offset < current) {
					const { bytesRead } = await this.handle.read(
						buffer,
						0,
						Math.min(buffer.length, current - this.offset),
						this.offset,
					);
					if (bytesRead > 0) {
						this.offset += bytesRead;
						this.idle = 0;
						this.push(Buffer.from(buffer.subarray(0, bytesRead)));
						return;
					}
				}
				// Drained to the current end. The writer renames the file away
				// once it is done, so a missing path means no more is coming.
				if (!existsSync(this.path)) return void this.push(null);
				await new Promise((r) => setTimeout(r, TAIL_POLL_MS));
				this.idle += TAIL_POLL_MS;
				if (this.idle >= TAIL_IDLE_MS) {
					log.warn(`Download stopped growing, ending the song early: ${this.path}`);
					return void this.push(null);
				}
			}
		} catch (error) {
			this.destroy(error as Error);
		} finally {
			this.busy = false;
		}
	}

	_destroy(error: Error | null, callback: (error: Error | null) => void) {
		this.handle?.close().catch(() => {});
		this.handle = null;
		callback(error);
	}
}

/**
 * Look at the first chunk to decide whether the source is WebM, then hand back
 * a stream that still starts at byte zero.
 *
 * yt-dlp's `bestaudio` is WebM/Opus for effectively every YouTube video, but
 * not quite all of them, so the ffmpeg path stays as a fallback.
 */
export async function peekWebm(
	source: Readable,
): Promise<{ isWebm: boolean; stream: Readable }> {
	const head = await new Promise<Buffer | null>((resolve) => {
		const cleanup = () => {
			source.off("data", onData);
			source.off("end", onEnd);
			source.off("error", onEnd);
			source.pause();
		};
		const onData = (chunk: Buffer) => {
			cleanup();
			resolve(chunk);
		};
		const onEnd = () => {
			cleanup();
			resolve(null);
		};
		source.once("data", onData);
		source.once("end", onEnd);
		source.once("error", onEnd);
	});

	const isWebm =
		!!head && head.length >= 4 && head.readUInt32BE(0) === EBML_MAGIC;

	// Put the consumed chunk back in front of the rest
	const stream = new PassThrough();
	if (head) stream.write(head);
	source.pipe(stream);
	return { isWebm, stream };
}

function copyStreamSafe(
	tag: string,
	rawStream: Readable,
	preData?: (string | Buffer<ArrayBufferLike>)[],
): Readable {
	const passThrough = new PassThrough();
	if (preData) {
		for (const data of preData) {
			passThrough.write(data);
		}
	}
	const dataHandler = (data: any) => {
		if (!passThrough.writable) {
			log.debug("Copied stream not writable, called by " + tag);
			return rawStream.removeListener("data", dataHandler);
		}
		passThrough.write(data);
	};
	rawStream.on("data", dataHandler);
	rawStream.on("end", () => {
		if (!passThrough.writableEnded) passThrough.end();
	});
	rawStream.on("error", (err) => {
		log.warn("Audio stream broke off", { error: err });
		passThrough.destroy(err);
	});
	return passThrough;
}

/**
 * Decode any container/codec ffmpeg understands into raw signed 16-bit
 * little-endian PCM at the Discord sample rate.
 *
 * The returned stream is left in paused mode on purpose: whoever consumes it
 * pulls one Opus frame at a time, which keeps the un-adjusted audio in
 * ffmpeg's output buffer instead of downstream of the volume stage.
 */
export function decodeToPcm(source: Readable) {
	const args = [
		"-loglevel",
		"error",
		"-i",
		"pipe:0",
		"-vn",
		"-f",
		"s16le",
		"-ar",
		SAMPLE_RATE.toString(),
		"-ac",
		CHANNELS.toString(),
		"pipe:1",
	];

	const proc = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });

	const decoder = new TextDecoder();
	proc.stderr.on("data", (buf) =>
		log.error(`FFmpeg decode: ${decoder.decode(buf).trim()}`),
	);
	proc.on("error", (err) =>
		log.error("Could not run ffmpeg to decode", { error: err }),
	);

	const kill = () => {
		if (proc.exitCode === null && !proc.killed) proc.kill("SIGKILL");
	};
	proc.stdout.on("close", kill);

	source.on("error", (err: NodeJS.ErrnoException) => {
		log.warn("The audio to decode broke off", { error: err });
		kill();
	});
	// Skip pipeline(): a killed ffmpeg makes stdin throw EPIPE, which is
	// expected whenever playback is stopped early
	source.pipe(proc.stdin);
	proc.stdin.on("error", () => source.destroy());

	return { stream: proc.stdout, proc, kill };
}

export function clipAudio(source: Readable, start: number, end?: number) {
	if (start < 0) {
		throw new Error("Period start must be non-negative.");
	}
	if (end !== undefined && end <= 0) {
		throw new Error("Period end must be greater than zero.");
	}

	const args = [
		"-i",
		"pipe:0",
		"-ss",
		start.toString(),
		...(end ? ["-to", end.toString()] : []),
		"-c",
		"copy",
		"-c:a",
		"libopus",
		"-f",
		"webm",
		"pipe:1",
	];

	const proc = spawn("ffmpeg", args, {
		stdio: ["pipe", "pipe", "pipe"],
	});

	let buffer = Buffer.from([]);
	proc.stdout.on("data", (buf) => {
		buffer = Buffer.concat([buffer, buf]);
	});
	const decoder = new TextDecoder();
	let logMessage = "";
	proc.stderr.on("data", (buf) => {
		logMessage += decoder.decode(buf);
	});
	proc.on("error", (err) => {
		log.error("Could not run ffmpeg", { error: err, detail: logMessage });
	});

	const promise = new Promise<Buffer>((resolve) =>
		proc.stdout.on("close", () => {
			resolve(buffer);
		}),
	);

	pipeline(source, proc.stdin).catch((err: NodeJS.ErrnoException) =>
		// A skipped or stopped song closes the pipe early, which is no error
		log.at(["ERR_STREAM_PREMATURE_CLOSE", "EPIPE"].includes(err.code ?? "") ? "debug" : "error", "ffmpeg input broke off", { error: err }),
	);
	return {
		buffer: promise,
		copied: copyStreamSafe("clipAudio", proc.stdout),
		proc,
	};
}

/*
 * Create a Readable stream from yt-dlp, with caching
 */
export async function createYtDlpStream(
	url: string,
	force = false,
): Promise<Readable> {
	const id = getYouTubeVideoId(url);
	if (!id) throw new Error(`Invalid YouTube video URL: ${url}`);

	// Known to be too large to cache: straight from YouTube, nothing kept.
	if (streamsDirect(id)) return await directYtDlpStream(id);

	// The native path never keeps audio in memory. The download writes the
	// cache file and playback follows it, so a second listener joining mid
	// download reads the same file rather than a second copy of the bytes.
	if (useNativeFetch()) {
		try {
			await nativeFetchReady(id, force);
		} catch (error) {
			if (error instanceof TooLargeToCacheError) {
				return await directYtDlpStream(id);
			}
			throw error;
		}
		await markUsed(id);
		const stream = openCacheStream(id, true);
		if (!stream) throw new Error(`No cache file to play for ${id}`);
		return stream;
	}

	const fetchedStream = streams.get(id);
	if (fetchedStream && !force) {
		// it is still being fetched or already fetched in current process
		log.debug(`Stream hit memory: ${id}`);
		fetchedStream.joined = true;
		const readable = new Readable();
		for (const chunk of fetchedStream.data) {
			readable.push(chunk);
		}
		// all data is already in memory, so we can just end the stream by pushing null
		if (fetchedStream.rawStream?.closed) {
			readable.push(null);
			return readable;
		}
		fetchedStream.rawStream?.on("data", (chunk) => {
			readable.push(chunk);
		});
		fetchedStream.rawStream?.on("end", () => {
			readable.push(null);
		});
		return readable;
	}
	// Check if the file is already cached (fetched in previous process)
	if (isCached(id) && !force) {
		return await getFileCachedStream(id);
	}
	// Cache miss, we need to download the file
	log.debug(`Cache miss: ${id}, downloading...`);
	const resultStream = await prefetch(url, force);
	if (!resultStream) {
		log.debug(`Failed to create stream (cached already or downloading): ${id}`);
		const resultStream = streams.get(id);
		if (resultStream?.rawStream) {
			resultStream.joined = true;
			return copyStreamSafe(
				"createYtDlpStream (Cached or downloading)",
				resultStream.rawStream,
				resultStream.data,
			);
		}
		if (isCached(id)) {
			return await getFileCachedStream(id);
		}
		throw new Error(
			`Failed to create stream (cached already or downloading): ${id}`,
		);
	}
	const { copiedStream } = resultStream;
	if (!copiedStream?.readable) {
		log.debug(`Stream not found or not readable: ${id}`);
		throw new Error(`Stream not found or not readable: ${id}`);
	}
	return copiedStream;
}

/**
 * Stream a track from yt-dlp straight to the player, for one too large to
 * cache. Nothing is written to disk and nothing is kept in memory for a second
 * listener: each play is its own download.
 */
async function directYtDlpStream(id: string): Promise<Readable> {
	log.info(`Streaming ${id} without caching`);
	// Stopping playback destroys the stream; the download goes with it.
	const ytdlp = runYtdlp([
		`https://www.youtube.com/watch?v=${id}`,
		"--format",
		"bestaudio",
		"-q",
		"--no-playlist",
		"--force-ipv4",
		...jsRuntimeArgs(),
		"-o",
		"-",
	]);
	let stopped = false;
	ytdlp.stdout.on("error", (error) => {
		stopped = true;
		log.error(`Failed to run yt-dlp for ${id}`, { error });
	});
	ytdlp.stdout.once("close", () => {
		stopped = true;
	});
	void ytdlp.exitCode.then((code) => {
		if (code !== 0 && !stopped) {
			log.error(`Direct stream of ${id} ended early (exit ${code}): ${ytdlp.reason()}`);
		}
	});
	return ytdlp.stdout;
}

async function getFileCachedStream(id: string) {
	log.debug(`Cache hit: ${id}`);
	await markUsed(id);
	const stream = createReadStream(musicPath(id));
	const data: (string | Buffer)[] = [];
	stream.on("data", (chunk) => data.push(chunk));
	const promise = new Promise<void>((r) => stream.on("end", r));
	streams.set(id, {
		promise,
		rawStream: stream,
		data,
	});
	log.debug(`Stream created: ${id}`);
	return copyStreamSafe("getFileCachedStream", stream, data);
}
