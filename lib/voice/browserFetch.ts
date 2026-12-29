import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { logger } from "../log/logger";
import { readSetting } from "../setting";
import { AUDIO_BINDING, CAPTURE_SCRIPT, type PageState, STEP_SCRIPT } from "./browserPage";
import { cacheDir, musicPath, tempMusicPath } from "./cache";
import { WebmJoiner } from "./webmJoin";

const log = logger("download");

/**
 * Downloads a song the way a signed-out person listens to it: a real browser
 * opens the page, YouTube's own player plays it, and the audio the player
 * loads is kept.
 *
 * YouTube decides whether to ask for a sign-in while it answers the page,
 * before any script runs. What was seen to matter is whether the visitor is
 * new: a first-ever visit straight to a video is often refused, and the same
 * visitor asking again with the cookies YouTube just gave it is let through.
 * So the browser keeps one profile (`cache/browser`), starts a new one at the
 * home page, and asks once more when refused. It never signs in.
 */

const HOME = "https://www.youtube.com/";
/** How often the player is looked at and moved along */
const STEP_MS = 250;
/** Give up when no new audio has come for this long, adverts not counted */
const STALL_MS = 30_000;
/**
 * Sooner when some has come: YouTube was seen to stop giving audio at 60 s, on
 * two songs, and the page opened again may give the rest.
 */
const REOPEN_MS = 10_000;
/** How often the page is opened again for one song */
const REOPENS = 20;
/** How far before the end of what is saved the song is taken up again (s) */
const OVERLAP = 5;
/** Longest wait on adverts for one song, all together, when skipping them fails */
const ADVERT_MS = 3 * 60_000;
/** A browser asked to stop gets this long before it is made to */
const KILL_MS = 5_000;
/** Give up on the whole song after this, whatever is happening */
const TOTAL_MS = 15 * 60_000;
/** How long the home page gets to settle before the video is asked for */
const SETTLE_MS = 3_000;
/** Close the browser when nobody has needed it for this long */
const IDLE_MS = 5 * 60_000;
/** Longest wait for one answer from the browser: a frozen page gives none */
const ANSWER_MS = 30_000;
/** Songs played at once; more wait their turn, as each is a page playing video */
const MAX_TABS = 2;
/** The song's stream is the one as long as the song, give or take this (s) */
const LENGTH_SLACK = 3;

const NAMES = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "chrome"];
const APPS = [
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
	join(homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
];

/** The Chrome or Chromium to use, or null when there is none */
export function findBrowser(): string | null {
	const chosen = readSetting().BROWSER_BIN;
	const dirs = [...(process.env.PATH ?? "").split(delimiter), "/usr/bin", "/usr/local/bin", "/snap/bin"];
	const all = chosen ? [chosen] : [...APPS, ...dirs.filter(Boolean).flatMap((dir) => NAMES.map((name) => join(dir, name)))];
	return all.find((path) => {
		try {
			accessSync(path, constants.X_OK);
			return true;
		} catch {
			return false;
		}
	}) ?? null;
}

/** Whether songs the Rust fetcher cannot get should be tried in a browser */
export const useBrowserFetch = () => readSetting().USE_BROWSER_FETCH === true;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Listener = (method: string, params: Record<string, unknown>) => void;

/**
 * The browser's DevTools connection, over two pipes, one for every tab.
 *
 * Pipes rather than a port: nothing else on the machine can connect, and
 * Chrome closes by itself when the bot is gone, however it went. One left
 * running would hold the profile and keep every later one from starting.
 */
class DevTools {
	private next = 1;
	private waiting = new Map<number, { resolve(value: never): void; reject(error: Error): void }>();
	private listeners = new Map<string, Listener>();
	private closed: Error | null = null;

	constructor(private input: Writable, output: Readable) {
		let parts: Buffer[] = [];
		output.on("data", (data: Buffer) => {
			let from = 0;
			for (let end = data.indexOf(0); end !== -1; end = data.indexOf(0, from)) {
				parts.push(data.subarray(from, end));
				this.receive(Buffer.concat(parts).toString());
				parts = [];
				from = end + 1;
			}
			if (from < data.length) parts.push(data.subarray(from));
		});
		output.on("error", () => {});
		input.on("error", () => {});
	}

	private receive(text: string) {
		const message = JSON.parse(text);
		if (message.id === undefined) {
			this.listeners.get(message.sessionId)?.(message.method, message.params);
			return;
		}
		const call = this.waiting.get(message.id);
		if (message.error) call?.reject(new Error(message.error.message));
		else call?.resolve(message.result as never);
	}

	/** The browser is gone: nothing more will be answered */
	close(reason: Error) {
		this.closed ??= reason;
		for (const call of [...this.waiting.values()]) call.reject(this.closed);
	}

	send<T>(method: string, params: object = {}, sessionId?: string): Promise<T> {
		if (this.closed) return Promise.reject(this.closed);
		const id = this.next++;
		let timer: ReturnType<typeof setTimeout>;
		return new Promise<T>((resolve, reject) => {
			timer = setTimeout(() => reject(new Error(`the browser did not answer (${method})`)), ANSWER_MS);
			this.waiting.set(id, { resolve, reject });
			this.input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
		}).finally(() => {
			clearTimeout(timer);
			this.waiting.delete(id);
		});
	}

	listen(sessionId: string, listener: Listener) {
		this.listeners.set(sessionId, listener);
	}

	unlisten(sessionId: string) {
		this.listeners.delete(sessionId);
	}
}

interface Browser {
	process: ChildProcess;
	tools: DevTools;
	/** Resolves when it has stopped, and let go of the profile */
	gone: Promise<void>;
}

let browser: Browser | null = null;
/** The last browser on its way out; the next must not start before it is */
let leaving: Promise<void> = Promise.resolve();
let idle: ReturnType<typeof setTimeout> | undefined;

function start(): Browser {
	const path = findBrowser();
	if (!path) throw new Error("no Chrome or Chromium was found; set BROWSER_BIN");
	const child = spawn(path, [
		"--headless=new",
		"--remote-debugging-pipe",
		`--user-data-dir=${join(cacheDir(), "browser")}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--autoplay-policy=no-user-gesture-required",
		"--mute-audio",
		"--window-size=1280,800",
		// Chrome refuses to start as root with its sandbox on.
		...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
		"about:blank",
	], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
	// Heard first of all: a program that cannot be run has no pipes either.
	const stop = new Promise<Error>((resolve) => {
		child.on("error", resolve);
		child.on("exit", (code) => resolve(new Error(`the browser stopped (exit ${code})`)));
	});
	const [, , , input, output] = child.stdio;
	if (!input || !output) throw new Error(`could not run ${path}`);
	const tools = new DevTools(input as Writable, output as Readable);
	const gone = stop.then((reason) => {
		tools.close(reason);
		// By now `browser` may already be the one after it.
		if (browser?.process === child) browser = null;
	});
	return { process: child, tools, gone };
}

/** Close the browser now, for shutdown and when it has not been needed */
export function stopBrowser() {
	clearTimeout(idle);
	if (!browser) return;
	const { process: child, gone } = browser;
	leaving = gone;
	child.kill();
	const force = setTimeout(() => child.kill("SIGKILL"), KILL_MS);
	force.unref?.();
	gone.then(() => clearTimeout(force));
	browser = null;
}

async function running(): Promise<Browser> {
	await mkdir(join(cacheDir(), "browser"), { recursive: true });
	await leaving;
	browser ??= start();
	return browser;
}

let tabs = 0;
const queue: (() => void)[] = [];

/** Run `work` in a tab of its own, starting the browser when needed */
async function withTab<T>(work: (tab: Tab) => Promise<T>): Promise<T> {
	// A finished one hands its place on, so the count stays as it is.
	if (tabs >= MAX_TABS) await new Promise<void>((resolve) => queue.push(resolve));
	else tabs++;
	clearTimeout(idle);
	try {
		const { tools } = await running();
		// A window of its own: a tab opened over another hides it, and Chrome does
		// not start a video in a hidden tab.
		const { targetId } = await tools.send<{ targetId: string }>("Target.createTarget", {
			url: "about:blank",
			newWindow: true,
		});
		let sessionId = "";
		try {
			({ sessionId } = await tools.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true }));
			return await work(new Tab(tools, sessionId));
		} finally {
			tools.unlisten(sessionId);
			await tools.send("Target.closeTarget", { targetId }).catch(() => {});
		}
	} finally {
		const next = queue.shift();
		if (next) next();
		else if (--tabs === 0) {
			idle = setTimeout(stopBrowser, IDLE_MS);
			idle.unref?.();
		}
	}
}

class Tab {
	constructor(private tools: DevTools, private session: string) {}

	async prepare(onAudio: (message: string) => void) {
		this.tools.listen(this.session, (method, params) => {
			if (method === "Runtime.bindingCalled" && params.name === AUDIO_BINDING) onAudio(String(params.payload));
		});
		await this.send("Page.enable");
		await this.send("Runtime.enable");
		await this.send("Runtime.addBinding", { name: AUDIO_BINDING });
		await this.send("Page.addScriptToEvaluateOnNewDocument", { source: CAPTURE_SCRIPT });
	}

	private send<T>(method: string, params: object = {}) {
		return this.tools.send<T>(method, params, this.session);
	}

	async goto(url: string) {
		const open = () => this.send<{ errorText?: string }>("Page.navigate", { url });
		let { errorText } = await open();
		// One lost connection is not worth failing a song over.
		if (errorText) ({ errorText } = await wait(1_000).then(open));
		if (errorText) throw new Error(`could not open YouTube: ${errorText}`);
	}

	/** Null while the page is between two documents */
	async evaluate<T>(expression: string): Promise<T | null> {
		const { result } = await this.send<{ result: { value?: T } }>("Runtime.evaluate", { expression, returnByValue: true });
		return result.value ?? null;
	}
}

/** What one of the page's players has loaded; null is a piece it gave up on */
interface Stream {
	seconds: number;
	pieces: (Buffer | null)[];
}

/**
 * The song's audio, picked out of everything the page's players loaded.
 *
 * The player may start over with a new stream in the middle of the song, for
 * example when the quality changes. It carries on from about where the last
 * one was, so the song moves to it, and what both have is written once.
 */
export class SongAudio {
	private streams = new Map<string, Stream>();
	private song: string | null = null;
	private joiner = new WebmJoiner();
	error: Error | null = null;

	constructor(private write: (bytes: Buffer) => void) {}

	get endMs() {
		return this.joiner.endMs;
	}

	/** One message from {@link CAPTURE_SCRIPT} */
	take(message: string) {
		const [id, seconds, kind, data = ""] = message.split("|");
		let stream = this.streams.get(id);
		if (!stream) this.streams.set(id, (stream = { seconds: 0, pieces: [] }));
		stream.seconds = Number(seconds) || stream.seconds;
		stream.pieces.push(kind === "abort" ? null : Buffer.from(data, "base64"));
		if (id === this.song) this.join(stream);
	}

	/**
	 * What the page shows now. The song is the stream as long as the video, and
	 * the one its player is playing: an advert can be as long as a short song.
	 */
	see(state: Pick<PageState, "seconds" | "ad" | "stream">) {
		if (state.ad || !(state.seconds > 0)) return;
		for (const [id, stream] of this.streams) {
			if (id === this.song || Math.abs(stream.seconds - state.seconds) > LENGTH_SLACK) continue;
			if (state.stream === null ? this.song !== null : state.stream !== id) continue;
			if (this.song !== null) this.streams.delete(this.song);
			this.song = id;
			this.joiner.reset();
			this.join(stream);
			return;
		}
	}

	private join(stream: Stream) {
		try {
			for (const piece of stream.pieces.splice(0)) {
				if (piece === null) this.joiner.reset();
				else for (const bytes of this.joiner.push(piece)) this.write(bytes);
			}
		} catch (error) {
			this.error ??= error as Error;
		}
	}
}

export interface BrowserFetchResult {
	title: string | null;
	bytes: number;
	durationMs: number;
}

/** The player gave up partway, so the rest may come from a page opened again */
class Stalled extends Error {}

/** YouTube's refusal of the visitor, as against of the video */
const refused = (state: PageState | null) => state?.status === "LOGIN_REQUIRED";

/** Told what the browser is doing, for someone watching */
export type Watcher = (doing: string, state?: PageState | null, audioMs?: number) => void;

/** Why it may have stopped, from what the page last showed */
const describe = (state: PageState | null) => !state ? "the page showed no player" : [
	state.error,
	state.playing ? `it was at ${state.at.toFixed(0)} s with ${state.loaded.toFixed(0)} s loaded` : "it was not playing",
	state.sound,
].filter(Boolean).join(", ");

async function listen(tab: Tab, audio: SongAudio, id: string, watch?: Watcher): Promise<PageState> {
	const deadline = Date.now() + TOTAL_MS;
	let last: PageState | null = null;
	let reached = audio.endMs;
	const before = reached;
	let moved = Date.now();
	let adverts = 0;
	while (Date.now() < deadline) {
		await wait(STEP_MS);
		const state = await tab.evaluate<PageState>(STEP_SCRIPT);
		if (state) {
			last = state;
			if (state.status && state.status !== "OK") {
				if (audio.endMs <= before) return state;
				throw new Stalled(`${state.status}: ${state.reason ?? "no reason given"}`);
			}
			if (state.live) throw new Error("live videos cannot be downloaded");
			audio.see(state);
		}
		if (audio.error) throw audio.error;
		watch?.("playing", state, audio.endMs);
		if (state?.ad) adverts += STEP_MS;
		if (audio.endMs > reached || (state?.ad && adverts < ADVERT_MS)) {
			reached = audio.endMs;
			moved = Date.now();
		}
		// The last block starts a little before the end it plays to.
		if (last && reached > 0 && reached >= last.seconds * 1000 - 1500 && (state?.ended || Date.now() - moved > 2_000)) return last;
		if (Date.now() - moved > (reached > before ? REOPEN_MS : STALL_MS)) {
			const at = reached ? `stopped at ${Math.round(reached / 1000)} s` : "never started";
			throw new Stalled(`the player ${at} (${describe(last)})`);
		}
	}
	throw new Error(`${id} took too long`);
}

/**
 * Play `id` in the browser and write its audio to the cache: `.temp.music`
 * while it comes in, which playback can already follow, then `.music`.
 */
export function browserFetch(id: string, dir = cacheDir(), home = HOME, watch?: Watcher): Promise<BrowserFetchResult> {
	watch?.("starting the browser");
	return withTab(async (tab) => {
		const temp = tempMusicPath(id, dir);
		const file = await open(temp, "w");
		let bytes = 0;
		let writing: Promise<unknown> = Promise.resolve();
		const audio = new SongAudio((chunk) => {
			bytes += chunk.length;
			writing = writing.then(() => file.appendFile(chunk));
			// Reported when it is awaited below, not as an unhandled rejection.
			writing.catch(() => {});
		});
		try {
			await tab.prepare((message) => audio.take(message));
			watch?.("opening the home page");
			await tab.goto(home);
			await wait(SETTLE_MS);
			const url = new URL(`watch?v=${id}`, home).href;
			watch?.("opening the song");
			await tab.goto(url);
			let state: PageState | undefined;
			let again = true;
			let reopened = 0;
			let saved = 0;
			while (!state) {
				try {
					state = await listen(tab, audio, id, watch);
					if (!refused(state) || !again) break;
					again = false;
					state = undefined;
					log.debug(`YouTube refused the browser for ${id}; asking once more as the same visitor`);
					watch?.("refused once; asking again");
					await wait(SETTLE_MS);
				} catch (error) {
					// Only while it helps: each page has to bring more than the last.
					if (!(error instanceof Stalled) || audio.endMs <= saved || reopened++ === REOPENS) throw error;
					saved = audio.endMs;
					log.debug(`${error.message} for ${id}; opening the page again`);
					watch?.(`${error.message}; opening the page again`);
				}
				const from = Math.max(0, Math.floor(audio.endMs / 1000) - OVERLAP);
				await tab.goto(from ? `${url}&t=${from}s` : url);
			}
			if (state.status !== "OK") throw new Error(`${state.status}: ${state.reason ?? "no reason given"}`);
			await writing;
			await file.close();
			await rename(temp, musicPath(id, dir));
			return { title: state.title, bytes, durationMs: audio.endMs };
		} catch (error) {
			await writing.catch(() => {});
			await file.close().catch(() => {});
			await rm(temp, { force: true });
			throw error;
		}
	});
}
