import { logger } from "./log/logger";
import { fontRequest, measure, onBackground, readFamily, type MoreFont, type TitleFont, titleFont } from "./logoFontPlan";
import { fetchLogo } from "./movingCover";
import type { ArtistLogo } from "./movingCoverPlan";
import { readSetting, type Setting } from "./setting";
import { intentServer, pictureEndpoint } from "./voice/intentServer";

/**
 * Has the model that reads voice commands choose the font of a song's title to go with the artist's logo,
 * where that model can see (Gemma 4). lib/songInfo.ts keeps the answer, so each logo is shown to it once.
 */

const log = logger("player");

/** Nobody waits for it, and a machine without a graphics card takes about a minute. */
const TIMEOUT_MS = 3 * 60_000;
/** After it failed, how long the model is left alone. */
const BACKOFF_MS = 10 * 60_000;
/** After someone began to speak to the bot, or it was given a command. */
const YIELD_MS = 30_000;
/** The logo fits in a square of this many pixels: larger ones take the model longer. */
const SIDE = 448;

let quietUntil = 0;
let reading: AbortController | null = null;

/** Whose logo it is, for the model to know. */
interface Artist {
	name: string;
	genres: string[];
}

/** What `read` gives; null when it cannot. */
function attempt<T>(read: () => T): T | null {
	try {
		return read();
	} catch {
		return null;
	}
}

/**
 * The font for this logo, or null when there is none to be had for it: asked again, it would be the same.
 * Undefined when it may be asked for later: there is no model that sees, it is busy, or it failed. Never throws.
 */
export async function readLogoFont(logo: ArtistLogo, { name, genres }: Artist, setting: Setting = readSetting(), more: MoreFont[] = []): Promise<TitleFont | null | undefined> {
	const endpoint = pictureEndpoint(setting);
	if (!endpoint || reading || Date.now() < quietUntil || intentServer()?.ready === false) return undefined;
	const stop = new AbortController();
	reading = stop;
	try {
		const picture = await fetchLogo(logo, SIDE);
		const letters = picture && attempt(() => measure(picture));
		if (!letters) return null;
		stop.signal.throwIfAborted();
		const response = await fetch(`${endpoint.url.replace(/\/+$/, "")}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(fontRequest(endpoint.model, onBackground(picture), name, genres, more)),
			signal: AbortSignal.any([stop.signal, AbortSignal.timeout(TIMEOUT_MS)]),
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`HTTP ${response.status}`);
		}
		const reply: unknown = await response.json();
		const family = attempt(() => readFamily(reply, more));
		return family && titleFont(family, letters);
	} catch (error) {
		if (!stop.signal.aborted) {
			quietUntil = Date.now() + BACKOFF_MS;
			log.warn("The model could not choose a font for an artist's logo", { error });
		}
		return undefined;
	} finally {
		reading = null;
	}
}

/** Stop looking at a logo, and start with none for a while: someone needs the model. The logo is shown to it again later. */
export function stopReadingLogo() {
	quietUntil = Math.max(quietUntil, Date.now() + YIELD_MS);
	reading?.abort();
}

/** Forget that it failed. For tests. */
export function resetLogoFont() {
	quietUntil = 0;
}
