import type { CustomAudioPlayer } from "./custom";
import { languageText } from "./language";
import { serverValue } from "./serverSetting";
import { notify, playerLanguage } from "./songBan";

/**
 * The notice that a song was passed over for one of the server's own limits
 * (lib/moderation.ts); posted in the player's channel unless `send` is false.
 */
export function announceModerated(
	player: CustomAudioPlayer,
	title: string,
	why: "too_long" | "age_restricted",
	send = true,
) {
	const content =
		why === "too_long"
			? languageText("song_too_long_skipped", playerLanguage(player), {
					title,
					max: serverValue(player.guildId, "maxSongMinutes") ?? 0,
				})
			: languageText("age_restricted_skipped", playerLanguage(player), { title });
	if (send) notify(player, content);
	return content;
}
