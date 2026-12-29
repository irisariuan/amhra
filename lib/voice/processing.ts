import type { CustomAudioPlayer } from "../custom";
import type { Language } from "../interaction";
import { languageText } from "../language";
import { logger } from "../log/logger";
import { timeFormat } from "./core";

/**
 * The answer to a jump to a part of the song that is not fetched yet. It is
 * kept up to date: how far the song is ready, and then that the place is.
 */

const log = logger("player");

const UPDATE_MS = 3_000;
/** An interaction's answer can be edited for 15 minutes. */
const GIVE_UP_MS = 14 * 60_000;

/** "This part is being processed", and under it how far one can jump by now. */
export function processingText(player: CustomAudioPlayer, language: Language) {
	const ready = Math.floor((player.fetchedMs ?? 0) / 1000);
	const text = languageText("seek_processing", language);
	return ready > 0 ? `${text}\n-# ${languageText("seek_processing_until", language, { pos: timeFormat(ready) })}` : text;
}

/**
 * Say so with `answer`, then keep that up to date with `edit` until `seconds`
 * can be jumped to or the song is over. Resolves once it is said.
 */
export async function answerProcessing(
	player: CustomAudioPlayer,
	seconds: number,
	language: Language,
	answer: (content: string) => Promise<unknown>,
	edit: (content: string) => Promise<unknown>,
	everyMs = UPDATE_MS,
) {
	const song = player.nowPlaying;
	const since = Date.now();
	let shown = processingText(player, language);
	await answer(shown);
	const look = async () => {
		const over = player.nowPlaying !== song || !player.isPlaying;
		const ready = !over && player.canReach(Math.ceil(seconds));
		const text = over
			? languageText("skip_cancel_song_changed", language)
			: ready
				? languageText("seek_ready", language, { pos: timeFormat(seconds), posNum: Math.ceil(seconds) })
				: processingText(player, language);
		try {
			if (text !== shown) await edit(text);
			shown = text;
		} catch (error) {
			// Deleted, most likely
			return void log.debug("Could not update a processing answer", { guild: player.guildId, error });
		}
		if (!over && !ready && Date.now() - since < GIVE_UP_MS) later();
	};
	const later = () => void setTimeout(look, everyMs).unref?.();
	later();
}
