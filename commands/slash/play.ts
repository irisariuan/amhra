import { serverValue } from "../../lib/serverSetting";
import { type Command } from "../../lib/interaction";

import { SlashCommandBuilder } from "discord.js";
import {
	getYouTubePlaylist,
	searchYouTube,
	type YouTubePlaylist,
	type YouTubeVideo,
} from "../../lib/youtube";
import { languageText } from "../../lib/language";
import { dcb, globalApp, misc } from "../../lib/misc";
import {
	createResource,
	ensureVoiceConnection,
	getAudioPlayer,
	getBotVoiceChannel,
	getConnection,
	getVideoInfo,
	isPlaylist,
	isVideo,
	needsHelper,
	scopedHelper,
} from "../../lib/voice/core";
import { helperJoinPending, joinHelperVoice } from "../../lib/voice/native";
import { runningFleet } from "../../lib/fleet/fleet";
import { sendInteractionSkipMessage } from "../../lib/voice/segment";
import { offerQueueAlternatives } from "../../lib/voice/searchPick";
import {
	discordTime,
	findUpcoming,
	requestSchedule,
} from "../../lib/voice/schedule";
import { readSetting } from "../../lib/setting";
import { reportFound } from "../../lib/voice/voiceInteraction";
import { queueOf, queueOption, queueRefusal, respondQueues } from "../../lib/voice/queueOption";
import { isMusicLink, readMusicLink, resolveMusicLink } from "../../lib/musicLinks";
import { firstMatch, linkTitle, queueRestOfLink } from "../../lib/voice/musicLinkQueue";

const setting = readSetting();

export default {
	data: new SlashCommandBuilder()
		.setName("play")
		.setDescription("Play music")
		.addStringOption((opt) =>
			opt
				.setName("search")
				.setDescription("Play a link or searching on YouTube")
				.setRequired(true),
		)
		.addBooleanOption((opt) =>
			opt
				.setName("force")
				.setDescription(
					"Skip the cache and force to download, only use when the song is not playing correctly",
				),
		)
		.addBooleanOption((opt) =>
			opt.setName("next").setDescription("Add the song to play next"),
		)
		.addNumberOption((opt) =>
			opt
				.setName("volume")
				.setDescription("Set volume")
				.setMaxValue(500)
				.setMinValue(0),
		)
		.addIntegerOption(
			queueOption("The queue to play it on, 1 if left empty; a new number starts another queue"),
		),
	async autocomplete({ interaction, client, language }) {
		return respondQueues(interaction, client, language, { offerNew: true });
	},
	async execute({ interaction, client, language }) {
		if (!interaction.guild)
			return await interaction.reply({
				content: languageText("server_only_command", language),
			});
		if (
			!interaction.member ||
			!("voice" in interaction.member) ||
			!interaction.member.voice.channel
		)
			return await interaction.reply({
				content: languageText("user_not_in_voice", language),
			});
		const botVoiceChannel = getBotVoiceChannel(interaction.guild, client);
		// The main bot is playing in another channel: a free helper bot comes
		// to this one instead (lib/fleet/).
		const wantsHelper = needsHelper(interaction.guild, interaction.member.voice.channel.id);
		const helpers = runningFleet();
		if (
			botVoiceChannel &&
			// existing connection
			getConnection(interaction.guild.id) &&
			interaction.member.voice.channel.id !== botVoiceChannel.id &&
			!(
				wantsHelper &&
				(helpers?.hasFreeHelper(interaction.guild.id) ||
					helperJoinPending(interaction.guild.id, interaction.member.voice.channel.id))
			)
		) {
			return await interaction.reply({
				content: languageText(helpers?.status().length ? "no_free_helper" : "not_same_voice", language),
			});
		}
		const queue = queueOf(interaction);
		const refusal = queueRefusal(queue, language);
		if (refusal) return interaction.reply({ content: refusal });
		// A helper plays one queue; the extra ones mix into the main bot.
		if ((wantsHelper || scopedHelper(interaction.guild.id)) && queue !== null && queue !== 1) {
			return interaction.reply({ content: languageText("helper_one_queue", language) });
		}
		//prevent error caused by long response time

		await interaction.deferReply();

		if (!interaction.member || !("voice" in interaction.member)) {
			return interaction.editReply(misc.errorMessageObj(language));
		}

		const input = interaction.options.getString("search", true);
		const force = interaction.options.getBoolean("force") ?? false;
		const next = interaction.options.getBoolean("next") ?? false;
		const voiceChannel = interaction.member.voice.channel;
		if (wantsHelper) {
			try {
				await joinHelperVoice(voiceChannel);
			} catch (error) {
				globalApp.warn(`No helper could join ${voiceChannel.id}: ${(error as Error).message}`);
				return interaction.editReply(languageText("no_free_helper", language));
			}
		}
		const connection = ensureVoiceConnection(interaction);

		dcb.log(
			`Connected to voice channel (ID: ${voiceChannel.id}, Guild ID: ${interaction.guildId})`,
		);

		const player = getAudioPlayer(
			client,
			interaction.guild.id,
			interaction.channel,
			language,
			{ createPlayer: true, queue },
		);

		if (!player || !connection) {
			throw new Error("Execution Error");
		}
		connection.subscribe(player);
		// The first song of a session: their own start choices apply
		player.startedBy(interaction.user.id);

		// Whatever throws from here on (a failed reply before anything is
		// queued, say) must not leave the session marked as theirs: a no-op
		// once something is queued or playing.
		try {
			//searching data on youtube and add to queue
			// find if there is cache, cache is saved in YoutubeVideo form
			// resultUrl could be a video or playlist
			let resultUrl: string;
			// Shown as the link text in the reply, and said by a voice command.
			// Left unset for a pasted video link, whose title is only looked up if
			// the reply needs it, so a voice command says it only if it starts now.
			let resultTitle: string | undefined;
			// Set only when the input was a free-text search, so the user can be
			// offered the other hits once something is already playing
			let alternatives: {
				results: YouTubeVideo[];
				chosenUrl: string;
			} | null = null;
			// Whether a whole set was queued, for the wording of the reply
			let queuedList = false;
			// Spotify or Apple Music: the songs still to be found on YouTube, and
			// the line telling the user they are on their way
			let laterSongs: (() => void) | null = null;
			let musicNote = "";
			// Checked before the video case: a link shared from an open playlist is a
			// watch URL carrying `list=`, and reading it as a single video would
			// queue one song where the whole set was asked for
			if (isMusicLink(input)) {
				// Neither service can be streamed, so each song is found on
				// YouTube. The first is found now, to start playing; the rest
				// are found and queued in order once the reply is out.
				const link = await resolveMusicLink(input);
				const listing = link ? await readMusicLink(link).catch((error) => {
					globalApp.err(`Failed to read ${link.url}: `, error);
					return null;
				}) : null;
				if (!listing) {
					player.startFailed(interaction.user.id);
					return interaction.editReply(languageText("music_link_unreadable", language));
				}
				if (!listing.tracks.length) {
					player.startFailed(interaction.user.id);
					return interaction.editReply(languageText("empty_playlist", language));
				}
				const first = await firstMatch(listing.tracks);
				if (!first) {
					player.startFailed(interaction.user.id);
					return interaction.editReply(
						languageText(listing.tracks.length > 1 ? "music_link_no_matches" : "music_link_no_match", language),
					);
				}
				player.addToQueue(first.video.url, false, next ? 0 : undefined);
				if (listing.link.kind === "track") {
					resultUrl = first.video.url;
					resultTitle = first.video.title;
				} else {
					queuedList = true;
					resultUrl = listing.link.url;
					resultTitle = linkTitle(listing.title || first.video.title);
					const rest = listing.tracks.length - first.index - 1;
					if (rest > 0) {
						musicNote = `\n${languageText("music_link_matching", language, { count: rest })}`;
					}
					laterSongs = () =>
						void queueRestOfLink({
							interaction,
							player,
							listing,
							first,
							next,
							language,
						}).catch((error) => globalApp.err("Failed to queue the rest of a music link: ", error));
				}
			} else if (isPlaylist(input)) {
				let playlist: YouTubePlaylist;
				const cached = client.cache.get(input);
				if (cached?.isPlaylist()) {
					playlist = cached.value;
				} else {
					try {
						playlist = await getYouTubePlaylist(input);
					} catch (e) {
						globalApp.err("Failed to read playlist: ", e);
						player.startFailed(interaction.user.id);
						return interaction.editReply(
							languageText("error", language),
						);
					}
					client.cache.set(input, playlist, "playlist");
				}

				if (!playlist.videos.length) {
					player.startFailed(interaction.user.id);
					return interaction.editReply(
						languageText("empty_playlist", language),
					);
				}
				player.bulkAddToQueue(
					playlist.videos.map((v) => v.url),
					false,
					next ? 0 : undefined,
				);
				queuedList = true;
				resultUrl = playlist.url;
				resultTitle = playlist.title;
			} else if (isVideo(input)) {
				// A premiere cannot be played before it starts, so rather than
				// queueing something that will fail, it is set to cut in when it does
				const upcoming =
					serverValue(interaction.guild.id, "autoSchedulePremieres") !== false
						? await findUpcoming(input)
						: null;
				if (upcoming) {
					const result = await requestSchedule({
						guildId: interaction.guild.id,
						url: input,
						at: null,
						channelId: interaction.channelId,
						createdBy: interaction.user.displayName,
						language,
						upcoming,
						queue,
					});
					if ("entry" in result) {
						player.startFailed(interaction.user.id);
						return interaction.editReply({
							content: languageText("schedule_premiere_added", language, {
								title: result.entry.title,
								url: result.entry.url,
								...discordTime(result.entry.at),
							}),
						});
					}
				}
				resultUrl = input;
				player.addToQueue(resultUrl, false, next ? 0 : undefined);

				// searching on YouTube
			} else {
				// Kept so the user can switch to another hit afterwards; a cache hit
				// only remembers the best match, so there is nothing to offer then
				let searchResults: YouTubeVideo[] = [];
				const cached = client.cache.get(input);
				if (cached?.isVideo()) {
					resultUrl = cached.value.url;
					resultTitle = cached.value.title;
				} else {
					const query = await searchYouTube(input);
					if (!query.length) {
						player.startFailed(interaction.user.id);
						return interaction.editReply(
							misc.errorMessageObj(language),
						);
					}
					client.cache.set(input, query[0], "video");
					resultUrl = query[0].url;
					resultTitle = query[0].title;
					searchResults = query;
				}
				player.addToQueue(resultUrl, false, next ? 0 : undefined);
				alternatives = { results: searchResults, chosenUrl: resultUrl };
			}

			if (resultTitle) {
				reportFound(interaction, { title: resultTitle, queued: player.isPlaying, next });
			}

			// start playing if the player is not playing
			if (!player.isPlaying) {
				dcb.log("Started to play music");
				try {
					const videoUrl = player.getNextQueueItem();
					if (!videoUrl) {
						player.startFailed(interaction.user.id);
						return interaction.editReply(
							misc.errorMessageObj(language),
						);
					}
					const data = await createResource(videoUrl, undefined, force);
					if (!data) {
						player.startFailed(interaction.user.id);
						return interaction.editReply(
							misc.errorMessageObj(language),
						);
					}
					player.playResource(data);
					if (!resultTitle) {
						reportFound(interaction, { title: data.title, queued: false, next });
					}

					dcb.log(`Playing Searched URL ${videoUrl}`);
					await interaction.editReply({
						content:
							languageText("playing_display", language, {
								title: data.title,
								url: videoUrl,
							}) + musicNote,
						flags: ["SuppressEmbeds"],
					});
					laterSongs?.();
					if (alternatives) {
						await offerQueueAlternatives({
							interaction,
							player,
							...alternatives,
						});
					}
					if (data.segments && player.currentSegment()) {
						if (player.customSetting.autoSkipSegment) {
							await player.skipCurrentSegment();
						} else {
							await sendInteractionSkipMessage(interaction, player);
						}
					}
					// The track is playing, not queued. Falling through to the
					// queue reply below would overwrite "now playing" with "added
					// to queue" and offer the search alternatives a second time.
					return;
				} catch (e) {
					globalApp.err(
						"An error occurred while trying to start playing music: ",
						e,
					);
					// Nothing started (a no-op once the track is playing)
					player.startFailed(interaction.user.id);
					return interaction.editReply(languageText("error", language));
				}
			}

			// respond to interaction
			dcb.log("Searched URL and added URL to queue");
			const baseText = queuedList
				? "playlist_add_to_queue"
				: "add_to_queue";
			const title =
				resultTitle ??
				(await getVideoInfo(resultUrl).catch(() => null))?.video_details
					.title ??
				input;
			const reply = await interaction.editReply({
				content:
					languageText(
						next ? `${baseText}_next` : baseText,
						language,
						{
							title,
							url: resultUrl,
						},
					) + musicNote,
				flags: ["SuppressEmbeds"],
			});
			laterSongs?.();
			if (alternatives) {
				await offerQueueAlternatives({
					interaction,
					player,
					...alternatives,
				});
			}
			return reply;
		} catch (e) {
			player.startFailed(interaction.user.id);
			throw e;
		}
	},
} as Command<SlashCommandBuilder>;
