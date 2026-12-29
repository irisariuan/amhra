import z from "zod";
import { CustomAudioPlayer } from "../custom";
import { misc } from "../misc";
import { logger } from "../log/logger";
import { timeFormat } from "./core";
import { answerProcessing } from "./processing";
import { languageText } from "../language";
import { mayPress } from "../moderation";
import {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	ChatInputCommandInteraction,
	ComponentType,
} from "discord.js";
import { Language } from "../interaction";

const log = logger("player");

export const cancelThreshold = 2; // in seconds, set to <=0 to disable
export const SKIP_BUTTON_ID = "skip";

export enum SegmentCategory {
	Sponsor = "sponsor",
	SelfPromotion = "selfpromo",
	Interaction = "interaction",
	Intro = "intro",
	Outro = "outro",
	Preview = "preview",
	MusicOffTopic = "music_offtopic",
	Filler = "filler",
}
export const segmentSchema = z.object({
	category: z.enum(SegmentCategory),
	segment: z.number().min(0).array().length(2),
	videoDuration: z.number().min(0),
	UUID: z.string(),
	locked: z.int(),
	votes: z.int(),
	description: z.string(),
});

interface CachedSegment {
	segment: Segment[];
	category: SegmentCategory[];
	fetchedTimestamp: number;
}

const cache = new Map<string, CachedSegment>();
export const segmentsSchema = z.array(segmentSchema);
/**
 * @description All numbers in seconds
 */
export type Segment = { segment: [number, number] } & z.infer<
	typeof segmentSchema
>;

export async function getSegments(
	id: string,
	categories: SegmentCategory[] = Object.values(SegmentCategory),
	useCache = true,
	ttl = 24 * 60 * 60 * 1000, // 1 day
): Promise<Segment[] | null> {
	const cached = cache.get(id);
	if (
		cached &&
		useCache &&
		cached.category === categories &&
		Date.now() - cached.fetchedTimestamp <= ttl
	) {
		return cached.segment;
	}
	const url = new URL("https://sponsor.ajay.app/api/skipSegments");
	url.searchParams.set("videoID", id);
	url.searchParams.set(
		"categories",
		`[${categories.map((v) => `"${v}"`).join(",")}]`,
	);
	const res = await fetch(url);
	if (!res.ok) return null;
	const result = await segmentsSchema
		.parseAsync(await res.json().catch(() => null))
		.catch(() => null);
	if (!result) {
		log.warn(`SponsorBlock sent segments for ${id} that could not be read`);
		return null;
	}
	const segments = result.filter(
		(v): v is Segment =>
			v.segment[0] !== undefined && v.segment[1] !== undefined,
	);
	if (useCache) {
		cache.set(id, {
			segment: segments,
			category: categories,
			fetchedTimestamp: Date.now(),
		});
	}
	return segments;
}

export async function deleteSkipMessage(player: CustomAudioPlayer) {
	if (!player.activeSkipMessage) return false;
	if (await player.activeSkipMessage.delete().catch(() => null)) {
		player.activeSkipMessage = null;
		return true;
	}
	return false;
}

/**
 * Claim the skip message for `segment` of the current song, or null when
 * another caller already has it.
 *
 * Synchronous on purpose: callers race on the awaits that follow (deleting the
 * previous message, sending this one), so the claim has to land before any of
 * them for the second caller to see it.
 */
function claimSkipMessage(player: CustomAudioPlayer, segment: Segment) {
	const key = `${player.playCounter}:${segment.UUID}`;
	if (player.skipMessageFor === key) return null;
	player.skipMessageFor = key;
	return key;
}

/** Let the segment be announced again, e.g. after seeking back into it. */
function releaseSkipMessage(player: CustomAudioPlayer, key: string) {
	if (player.skipMessageFor === key) player.skipMessageFor = null;
}

export async function sendInteractionSkipMessage(
	interaction: ChatInputCommandInteraction,
	player: CustomAudioPlayer,
	force = true,
) {
	const skipTo = player.currentSegment();
	if (
		!skipTo ||
		!player.isPlaying ||
		!player.nowPlaying?.segments ||
		player.nowPlaying.segments.length <= 0
	) {
		return false;
	}
	if (
		cancelThreshold > 0 &&
		Math.abs(skipTo.segment[1] - skipTo.segment[0]) <= cancelThreshold
	) {
		return false;
	}
	const key = claimSkipMessage(player, skipTo);
	if (!key) return false;
	try {
		return await promptInteractionSkip(interaction, player, skipTo, force);
	} finally {
		releaseSkipMessage(player, key);
	}
}

async function promptInteractionSkip(
	interaction: ChatInputCommandInteraction,
	player: CustomAudioPlayer,
	skipTo: Segment,
	force: boolean,
) {
	if (player.activeSkipMessage) {
		if (force) {
			if (!(await deleteSkipMessage(player))) {
				log.warn("Could not delete the last skip message", { guild: player.guildId });
			}
		} else {
			return false;
		}
	}
	const count = player.playCounter;
	const response = await interaction.followUp({
		content: languageText("segment_skip_message", player.currentLanguage, {
			pos: timeFormat(skipTo.segment[1]),
			posNum: Math.round(skipTo.segment[1]),
		}),
		components: [
			new ActionRowBuilder<ButtonBuilder>().addComponents(
				new ButtonBuilder()
					.setLabel(
						languageText("skip_label", player.currentLanguage),
					)
					.setStyle(ButtonStyle.Primary)
					.setCustomId(SKIP_BUTTON_ID),
			),
		],
	});
	player.activeSkipMessage = response;
	try {
		const confirmation = await response.awaitMessageComponent({
			componentType: ComponentType.Button,
			filter: mayPress("skipnonmusic", player.currentLanguage),
			time: Math.min(10 * 1000, skipTo.segment[1] * 1000),
		});
		if (player.playCounter !== count) {
			await confirmation.update({
				content: languageText(
					"skip_cancel_song_changed",
					player.currentLanguage,
				),
				components: [],
			});
			return true;
		}
		if (confirmation.customId === SKIP_BUTTON_ID) {
			const result = await player.skipCurrentSegment({ asked: true });
			if (result.processing) {
				await answerProcessing(
					player,
					result.skipTo.segment[1],
					player.currentLanguage,
					(content) => confirmation.update({ content, components: [] }),
					(content) => confirmation.editReply({ content }),
				);
				return true;
			}
			if (!result.success) {
				await confirmation.update({
					...misc.errorMessageObj(player.currentLanguage),
					components: [],
				});
				return true;
			}
			await confirmation.update({
				content: languageText(
					result.skipped ? "segment_skip_next" : "segment_skip",
					player.currentLanguage,
					{
						pos: timeFormat(skipTo.segment[1]),
					},
				),
				components: [],
			});
			return true;
		}
	} catch {
		if (response.deletable) {
			await response.delete().catch(() => {});
			return false;
		}
		if (response.editable) {
			await response
				.edit({
					content: languageText(
						"skip_cancel_timeout",
						player.currentLanguage,
					),
					components: [],
				})
				.catch(() => {});
		}
	}
	return true;
}

/**
 * Set to <=0 to disable this feature
 * @param [force=true] - Whether to force send the skip message even if there is already one
 *
 * Default is true, which means it will delete the previous skip message if it exists
 *
 * @description Sends a skip message to the channel if the current segment is not music
 * and waits for the skip button to skip to the next segment or to the end of the song
 * @returns Whether the skip message was sent or not
 */
export async function sendSkipMessage(player: CustomAudioPlayer, force = true) {
	// Most songs have no non-music segments, and a seek asks after every one:
	// nothing to announce is the normal answer, not something to warn about.
	if (
		!player.isPlaying ||
		!player.nowPlaying?.segments ||
		player.nowPlaying.segments.length <= 0
	) {
		return false;
	}
	if (!player.channel?.isSendable()) {
		log.warn("Cannot post in the player's channel, so no skip button", { guild: player.guildId });
		return false;
	}

	const segment = player.currentSegment();
	if (!segment) return false;
	if (
		cancelThreshold > 0 &&
		Math.abs(segment.segment[1] - segment.segment[0]) <= cancelThreshold
	) {
		return false;
	}
	const key = claimSkipMessage(player, segment);
	if (!key) return false;
	try {
		return await promptSkip(player, segment, force);
	} finally {
		releaseSkipMessage(player, key);
	}
}

async function promptSkip(
	player: CustomAudioPlayer,
	segment: Segment,
	force: boolean,
) {
	if (!player.nowPlaying || !player.channel?.isSendable()) return false;
	if (player.activeSkipMessage) {
		if (force) {
			if (!(await deleteSkipMessage(player))) {
				log.warn("Could not delete the last skip message", { guild: player.guildId });
			}
		} else {
			return false;
		}
	}

	const count = player.playCounter;
	const skipTo = segment.segment[1];
	const isSkippingSong =
		Math.abs(skipTo - player.nowPlaying.details.durationInSec) <= 1;
	const response = await player.channel.send({
		content: isSkippingSong
			? languageText("segment_skip_message_next", player.currentLanguage)
			: languageText("segment_skip_message", player.currentLanguage, {
					pos: timeFormat(skipTo),
					posNum: Math.round(skipTo),
				}),
		components: [
			new ActionRowBuilder<ButtonBuilder>().addComponents(
				new ButtonBuilder()
					.setLabel(languageText("skip_label", player.currentLanguage))
					.setStyle(ButtonStyle.Primary)
					.setCustomId(SKIP_BUTTON_ID),
			),
		],
	});
	player.activeSkipMessage = response;
	try {
		const confirmation = await response.awaitMessageComponent({
			componentType: ComponentType.Button,
			filter: mayPress("skipnonmusic", player.currentLanguage),
			time: Math.min(10 * 1000, skipTo * 1000),
		});
		if (response.id !== player.activeSkipMessage?.id) {
			if (response.deletable) {
				await response.delete().catch(() => {});
			}
			log.debug("Skip button was replaced by a newer one", { guild: player.guildId });
			return false;
		}
		player.activeSkipMessage = null;
		log.info("Skip button pressed: skipping the non-music part", { guild: player.guildId });
		if (!player.currentSegment()) {
			await confirmation.update({
				content: languageText(
					"skip_cancel_no_non_music",
					player.currentLanguage,
				),
				components: [],
			});
			return true;
		}
		if (player.playCounter !== count) {
			await confirmation.update({
				content: languageText(
					"skip_cancel_song_changed",
					player.currentLanguage,
				),
				components: [],
			});
			return true;
		}
		if (isSkippingSong) {
			player.stop();
			await confirmation.update({
				content: languageText(
					"segment_skip_next",
					player.currentLanguage,
				),
				components: [],
			});
			return true;
		}
		const result = await player.skipCurrentSegment({ asked: true });
		if (result.processing) {
			await answerProcessing(
				player,
				result.skipTo.segment[1],
				player.currentLanguage,
				(content) => confirmation.update({ content, components: [] }),
				(content) => confirmation.editReply({ content }),
			);
			return true;
		}
		if (!result.success) {
			await confirmation.update({
				...misc.errorMessageObj(player.currentLanguage),
				components: [],
			});
			return true;
		}
		await confirmation.update({
			content: languageText(
				result.skipped ? "segment_skip_next" : "segment_skip",
				player.currentLanguage,
				{
					pos: timeFormat(skipTo),
				},
			),
			components: [],
		});
		return true;
	} catch {
		if (response.id !== player.activeSkipMessage?.id) return false;
		player.activeSkipMessage = null;
		if (response.deletable) {
			await response.delete().catch(() => {});
			return true;
		}
		if (response.editable) {
			await response
				.edit({
					content: languageText(
						"skip_cancel_timeout",
						player.currentLanguage,
					),
					components: [],
				})
				.catch(() => {});
		}
		log.debug("Skip button timed out", { guild: player.guildId });
		return true;
	}
}
