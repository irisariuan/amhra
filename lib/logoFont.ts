import { logger } from "./log/logger";
import { fontLike, fontRequest, measure, onBackground, readFamily, type TitleFont } from "./logoFontPlan";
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
/** After it was stopped for a command. */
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

/** The font for this logo; null when there is no model that sees, it is busy, or it failed. Never throws. */
export async function readLogoFont(logo: ArtistLogo, { name, genres }: Artist, setting: Setting = readSetting()): Promise<TitleFont | null> {
	const endpoint = pictureEndpoint(setting);
	if (!endpoint || reading || Date.now() < quietUntil || intentServer()?.ready === false) return null;
	const stop = new AbortController();
	reading = stop;
	try {
		const picture = await fetchLogo(logo, SIDE);
		const letters = measure(picture);
		if (!letters) throw new Error("the logo is empty");
		stop.signal.throwIfAborted();
		const response = await fetch(`${endpoint.url.replace(/\/+$/, "")}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(fontRequest(endpoint.model, onBackground(picture), name, genres)),
			signal: AbortSignal.any([stop.signal, AbortSignal.timeout(TIMEOUT_MS)]),
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`HTTP ${response.status}`);
		}
		return { family: readFamily(await response.json()), ...fontLike(letters) };
	} catch (error) {
		quietUntil = Date.now() + (stop.signal.aborted ? YIELD_MS : BACKOFF_MS);
		if (!stop.signal.aborted) log.warn("The model could not choose a font for an artist's logo", { error });
		return null;
	} finally {
		reading = null;
	}
}

/** Stop looking at a logo: someone waits for the model. The logo is shown to it again later. */
export function stopReadingLogo() {
	reading?.abort();
}

/** Forget that it failed. For tests. */
export function resetLogoFont() {
	quietUntil = 0;
}
