import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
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
/** Give up on the whole song after this, whatever is happening */
const TOTAL_MS = 15 * 60_000;
/** How long the home page gets to settle before the video is asked for */
const SETTLE_MS = 3_000;
/** Close the browser when nobody has needed it for this long */
const IDLE_MS = 5 * 60_000;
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

/** The browser's DevTools connection, one socket for every tab */
class DevTools {
	private next = 1;
	private waiting = new Map<number, { resolve(value: never): void; reject(error: Error): void }>();
	private listeners = new Map<string, Listener>();

	private constructor(private socket: WebSocket) {
		socket.onmessage = ({ data }) => {
			const message = JSON.parse(String(data));
			if (message.id === undefined) {
				this.listeners.get(message.sessionId)?.(message.method, message.params);
				return;
			}
			const call = this.waiting.get(message.id);
			this.waiting.delete(message.id);
			if (message.error) call?.reject(new Error(message.error.message));
			else call?.resolve(message.result as never);
		};
		socket.onclose = () => {
			for (const call of this.waiting.values()) call.reject(new Error("the browser closed"));
			this.waiting.clear();
		};
	}

	static connect(url: string) {
		return new Promise<DevTools>((resolve, reject) => {
			const socket = new WebSocket(url);
			const tools = new DevTools(socket);
			socket.onopen = () => resolve(tools);
			socket.onerror = () => reject(new Error("could not connect to the browser"));
		});
	}

	get open() {
		return this.socket.readyState === WebSocket.OPEN;
	}

	send<T>(method: string, params: object = {}, sessionId?: string): Promise<T> {
		if (!this.open) return Promise.reject(new Error("the browser closed"));
		return new Promise<T>((resolve, reject) => {
			const id = this.next++;
			this.waiting.set(id, { resolve, reject });
			this.socket.send(JSON.stringify({ id, method, params, sessionId }));
		});
	}

	listen(sessionId: string, listener: Listener | null) {
		if (listener) this.listeners.set(sessionId, listener);
		else this.listeners.delete(sessionId);
	}
}

interface Browser {
	process: ChildProcess;
	tools: DevTools;
}

let browser: Promise<Browser> | null = null;
let users = 0;
let idle: ReturnType<typeof setTimeout> | undefined;

async function launch(): Promise<Browser> {
	const path = findBrowser();
	if (!path) throw new Error("no Chrome or Chromium was found; set BROWSER_BIN");
	const profile = join(cacheDir(), "browser");
	await mkdir(profile, { recursive: true });
	// Left by the last run; reading it now would give a port nobody answers on.
	const portFile = join(profile, "DevToolsActivePort");
	await rm(portFile, { force: true });
	const child = spawn(path, [
		"--headless=new",
		"--remote-debugging-port=0",
		`--user-data-dir=${profile}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--autoplay-policy=no-user-gesture-required",
		"--mute-audio",
		"--window-size=1280,800",
		// Chrome refuses to start as root with its sandbox on.
		...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
		"about:blank",
	], { stdio: "ignore" });
	let failed: Error | null = null;
	child.on("error", (error) => { failed = error; });
	child.on("exit", (code) => {
		failed ??= new Error(`the browser stopped (exit ${code})`);
		browser = null;
	});
	for (let waited = 0; waited < 20_000; waited += 100) {
		if (failed) throw failed;
		const [port, route] = (await readFile(portFile, "utf8").catch(() => "")).split("\n");
		if (port && route) return { process: child, tools: await DevTools.connect(`ws://127.0.0.1:${port}${route}`) };
		await wait(100);
	}
	child.kill();
	throw new Error("the browser did not start in 20 s");
}

/** Close the browser now, for shutdown */
export function stopBrowser() {
	clearTimeout(idle);
	const running = browser;
	browser = null;
	running?.then(({ process }) => process.kill(), () => {});
}

/** Run `work` in a tab of its own, starting the browser when needed */
async function withTab<T>(work: (tab: Tab) => Promise<T>): Promise<T> {
	clearTimeout(idle);
	users++;
	try {
		browser ??= launch();
		const starting = browser;
		const { tools } = await starting.catch((error) => {
			if (browser === starting) browser = null;
			throw error;
		});
		const { targetId } = await tools.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
		try {
			const { sessionId } = await tools.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
			return await work(new Tab(tools, sessionId));
		} finally {
			await tools.send("Target.closeTarget", { targetId }).catch(() => {});
		}
	} finally {
		if (--users === 0) {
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

/** The song's audio, picked out of everything the page's players loaded */
export class SongAudio {
	private streams = new Map<string, { joiner: WebmJoiner; held: Buffer[]; seconds: number }>();
	private song: string | null = null;
	/** The video's length, once the page has said it */
	seconds = 0;
	error: Error | null = null;

	constructor(private write: (bytes: Buffer) => void) {}

	get endMs() {
		return this.song === null ? 0 : (this.streams.get(this.song)?.joiner.endMs ?? 0);
	}

	/** One message from {@link CAPTURE_SCRIPT} */
	take(message: string) {
		if (this.error) return;
		const [id, seconds, kind, data = ""] = message.split("|");
		let stream = this.streams.get(id);
		if (!stream) this.streams.set(id, (stream = { joiner: new WebmJoiner(), held: [], seconds: 0 }));
		stream.seconds = Number(seconds) || stream.seconds;
		if (kind === "abort") return stream.joiner.reset();
		try {
			stream.held.push(...stream.joiner.push(Buffer.from(data, "base64")));
		} catch (error) {
			// An advert that cannot be read does not matter.
			if (id === this.song) this.error = error as Error;
			return;
		}
		this.flush();
	}

	/** Hand on what is known to be the song */
	flush() {
		if (this.song === null && this.seconds > 0) {
			for (const [id, { seconds }] of this.streams) {
				if (Math.abs(seconds - this.seconds) <= LENGTH_SLACK) this.song = id;
			}
		}
		if (this.song === null) return;
		const held = this.streams.get(this.song)?.held.splice(0) ?? [];
		for (const bytes of held) this.write(bytes);
	}
}

export interface BrowserFetchResult {
	title: string | null;
	bytes: number;
	durationMs: number;
}

/** YouTube's refusal of the visitor, as against of the video */
const refused = (state: PageState | null) => state?.status === "LOGIN_REQUIRED";

async function listen(tab: Tab, audio: SongAudio, id: string): Promise<PageState> {
	const deadline = Date.now() + TOTAL_MS;
	let last: PageState | null = null;
	let reached = 0;
	let moved = Date.now();
	while (Date.now() < deadline) {
		await wait(STEP_MS);
		const state = await tab.evaluate<PageState>(STEP_SCRIPT);
		if (state) {
			last = state;
			if (state.status && state.status !== "OK") return state;
			if (state.live) throw new Error("live videos cannot be downloaded");
			audio.seconds = state.seconds;
			audio.flush();
		}
		if (audio.error) throw audio.error;
		if (audio.endMs > reached || state?.ad) {
			reached = audio.endMs;
			moved = Date.now();
		}
		// The last block starts a little before the end it plays to.
		if (last && reached > 0 && reached >= last.seconds * 1000 - 1500 && (state?.ended || Date.now() - moved > 2_000)) return last;
		if (Date.now() - moved > STALL_MS) {
			const at = reached ? `stopped at ${Math.round(reached / 1000)} s` : "never started";
			throw new Error(`the player ${at}${last?.error ? ` (${last.error})` : ""}`);
		}
	}
	throw new Error(`${id} took too long`);
}

/**
 * Play `id` in the browser and write its audio to the cache: `.temp.music`
 * while it comes in, which playback can already follow, then `.music`.
 */
export function browserFetch(id: string, dir = cacheDir(), home = HOME): Promise<BrowserFetchResult> {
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
			await tab.goto(home);
			await wait(SETTLE_MS);
			const url = new URL(`watch?v=${id}`, home).href;
			await tab.goto(url);
			let state = await listen(tab, audio, id);
			if (refused(state)) {
				log.debug(`YouTube refused the browser for ${id}; asking once more as the same visitor`);
				await wait(SETTLE_MS);
				await tab.goto(url);
				state = await listen(tab, audio, id);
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
