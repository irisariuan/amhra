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
import { misc } from "../../lib/misc";
import { logger } from "../../lib/log/logger";
import {
	ensureVoiceConnection,
	getAudioPlayer,
	getVideoInfo,
	isPlaylist,
	isVideo,
	serverQueues,
} from "../../lib/voice/core";
import { botForCaller } from "../../lib/voice/callerBot";
import { sendInteractionSkipMessage } from "../../lib/voice/segment";
import { LoadDropped } from "../../lib/voice/loading";
import { followLoading } from "../../lib/voice/stallWatch";
import { offerQueueAlternatives } from "../../lib/voice/searchPick";
import {
	discordTime,
	findUpcoming,
	requestSchedule,
} from "../../lib/voice/schedule";
import { readSetting } from "../../lib/setting";
import { banUntilText, songBanFor, songFacts } from "../../lib/songBan";
import type { FoundBan } from "../../lib/songBanPlan";
import { reportFound } from "../../lib/voice/voiceInteraction";
import { queueOf, queueOption, queueRefusal, respondQueues } from "../../lib/voice/queueOption";
import { isMusicLink, readMusicLink, resolveMusicLink } from "../../lib/musicLinks";
import {
	firstMatch,
	leftOutNote,
	linkTitle,
	queueRestOfLink,
	serverLinkRules,
} from "../../lib/voice/musicLinkQueue";
import { addAllowance, commandOff, commandOffText, djRefused, guildMemberOf, memberIsDj, noteAdded, tooLongHere } from "../../lib/moderation";
import { modLog } from "../../lib/modLog";

const log = logger("commands");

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
		const bot = botForCaller(client, interaction.guild, interaction.member.voice.channel, language);
		if ("refusal" in bot) return await interaction.reply({ content: bot.refusal });
		const queue = queueOf(interaction);
		const refusal = queueRefusal(queue, language);
		if (refusal) return interaction.reply({ content: refusal });
		// The server's limits on how much one person queues, and how often
		// (lib/moderation.ts). DJs are held to neither.
		const dj = memberIsDj(guildMemberOf(interaction.guild, interaction.user));
		const allowance = addAllowance(
			interaction.guild.id,
			interaction.user.id,
			dj,
			serverQueues(client, interaction.guild.id),
			language,
		);
		if ("refusal" in allowance) {
			return interaction.reply({ content: allowance.refusal, allowedMentions: { parse: [] } });
		}
		// Marked now, before the search, so /play sent several times at once
		// does not get past the wait; taken back if nothing is added
		const unmark = noteAdded(interaction.guild.id, interaction.user.id);
		let added = false;
		//prevent error caused by long response time

		await interaction.deferReply();

		if (!interaction.member || !("voice" in interaction.member)) {
			unmark();
			return interaction.editReply(misc.errorMessageObj(language));
		}

		const input = interaction.options.getString("search", true);
		const force = interaction.options.getBoolean("force") ?? false;
		const next = interaction.options.getBoolean("next") ?? false;
		if (!(await bot.bring())) {
			unmark();
			return interaction.editReply(languageText("no_free_helper", language));
		}
		const connection = ensureVoiceConnection(interaction);


		const player = getAudioPlayer(
			client,
			interaction.guild.id,
			interaction.channel,
			language,
			{ createPlayer: true, queue },
		);

		if (!player || !connection) {
			unmark();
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
			// Songs banned in this server (lib/songBan.ts) are refused here, so
			// the person is told, rather than passed over once they come up
			const guildId = interaction.guild.id;
			const bannedFor = (url: string, title?: string | null) =>
				songBanFor(guildId, songFacts(url, title));
			const refuseBanned = (found: FoundBan, title: string) => {
				player.startFailed(interaction.user.id);
				return interaction.editReply({
					content: languageText(
						found.scope === "global" ? "song_ban_refused_global" : "song_ban_refused",
						language,
						{ title, until: banUntilText(found, language) },
					),
					flags: ["SuppressEmbeds"],
					allowedMentions: { parse: [] },
				});
			};
			// Said under the reply when a playlist had banned songs left out
			let banNote = "";
			const by = interaction.user.id;
			const maxMinutes = serverValue(guildId, "maxSongMinutes") ?? 0;
			const longFor = (seconds: number | null | undefined) => tooLongHere(guildId, seconds);
			const refuseLong = (title: string, url: string) => {
				player.startFailed(interaction.user.id);
				modLog(guildId, "too_long", { userId: by, title, url });
				return interaction.editReply({
					content: languageText("song_too_long", language, { title, max: maxMinutes }),
					flags: ["SuppressEmbeds"],
					allowedMentions: { parse: [] },
				});
			};
			// Checked before the video case: a link shared from an open playlist is a
			// watch URL carrying `list=`, and reading it as a single video would
			// queue one song where the whole set was asked for
			if (isMusicLink(input)) {
				// Neither service can be streamed, so each song is found on
				// YouTube. The first is found now, to start playing; the rest
				// are found and queued in order once the reply is out.
				const link = await resolveMusicLink(input);
				const listing = link ? await readMusicLink(link).catch((error) => {
					log.error(`Could not read ${link.url}`, { guild: interaction.guildId, error });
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
				// The server's rules hold for the songs found as for YouTube's:
				// bans, the longest song, their share of the queue, credited to them
				const rules = serverLinkRules(guildId, by, allowance.room);
				const { first, leftOut, missed, refused } = await firstMatch(listing.tracks, rules);
				banNote += leftOutNote(leftOut, rules, language);
				if (!first) {
					if (listing.link.kind === "track" && (leftOut.banned || leftOut.long)) {
						const title = refused?.title ?? listing.title;
						const url = refused?.url ?? listing.link.url;
						const found = refused ? bannedFor(refused.url, refused.title) : null;
						return found ? refuseBanned(found, title) : refuseLong(title, url);
					}
					player.startFailed(interaction.user.id);
					// Every song tried was found but may not be played here
					const key = !missed.length && (leftOut.banned || leftOut.long)
						? "music_link_none_allowed"
						: listing.tracks.length > 1
							? "music_link_no_matches"
							: "music_link_no_match";
					return interaction.editReply({
						content: languageText(key, language) + banNote,
						flags: ["SuppressEmbeds"],
					});
				}
				player.addToQueue(first.video.url, false, next ? 0 : undefined, true, by);
				if (listing.link.kind === "track") {
					resultUrl = first.video.url;
					resultTitle = first.video.title;
				} else {
					queuedList = true;
					resultUrl = listing.link.url;
					resultTitle = linkTitle(listing.title || first.video.title);
					const rest = listing.tracks.length - first.index - 1;
					if (rest > 0 && allowance.room <= 1) {
						// Their share of the queue holds the first song only
						banNote += leftOutNote(
							{ banned: 0, long: 0, limited: rest },
							rules,
							language,
						);
					} else if (rest > 0) {
						musicNote = `\n${languageText("music_link_matching", language, { count: rest })}`;
						laterSongs = () =>
							void queueRestOfLink({
								interaction,
								player,
								listing,
								first,
								next,
								language,
								rules,
								missedBefore: missed,
							}).catch((error) => log.error("Could not queue the rest of a music link", { guild: interaction.guildId, error }));
					}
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
						log.error(`Could not read playlist ${input}`, { guild: interaction.guildId, error: e });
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
				const allowed = playlist.videos.filter((v) => !bannedFor(v.url, v.title));
				const leftOut = playlist.videos.length - allowed.length;
				if (!allowed.length) {
					player.startFailed(interaction.user.id);
					return interaction.editReply(languageText("song_ban_playlist_all", language));
				}
				if (leftOut) banNote = `\n${languageText("song_ban_playlist_some", language, { count: leftOut })}`;
				// Too long for the server, then more than their share of the queue
				const short = allowed.filter((v) => !longFor(v.durationInSec));
				if (!short.length) {
					player.startFailed(interaction.user.id);
					return interaction.editReply(languageText("song_too_long_playlist_all", language, { max: maxMinutes }));
				}
				if (short.length < allowed.length) {
					banNote += `\n${languageText("song_too_long_playlist_some", language, { count: allowed.length - short.length, max: maxMinutes })}`;
				}
				const taken = Number.isFinite(allowance.room) ? short.slice(0, allowance.room) : short;
				if (taken.length < short.length) {
					banNote += `\n${languageText("queue_limit_playlist_some", language, { count: short.length - taken.length, max: serverValue(guildId, "queueLimit") ?? 0 })}`;
				}
				player.bulkAddToQueue(
					taken.map((v) => v.url),
					false,
					next ? 0 : undefined,
					undefined,
					by,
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
					// It would cut in on what plays then, as with /schedule
					const member = guildMemberOf(interaction.guild, interaction.user);
					const off = commandOff(guildId, interaction.user.id, "schedule", member);
					if (off || djRefused(guildId, member)) {
						player.startFailed(interaction.user.id);
						return interaction.editReply(
							off ? commandOffText(off, "schedule", language) : languageText("dj_only_command", language),
						);
					}
					const result = await requestSchedule({
						guildId: interaction.guild.id,
						voiceKey: player.voiceKey,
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
				// Its title is needed to check name bans; it is looked up to play it anyway
				const info = await getVideoInfo(input).catch(() => null);
				const found = bannedFor(input, info?.video_details.title);
				if (found) return refuseBanned(found, info?.video_details.title ?? input);
				if (longFor(info?.video_details.durationInSec)) return refuseLong(info?.video_details.title ?? input, input);
				resultUrl = input;
				player.addToQueue(resultUrl, false, next ? 0 : undefined, true, by);

				// searching on YouTube
			} else {
				// Kept so the user can switch to another hit afterwards; a cache hit
				// only remembers the best match, so there is nothing to offer then
				let searchResults: YouTubeVideo[] = [];
				const cached = client.cache.get(input);
				if (cached?.isVideo()) {
					const found = bannedFor(cached.value.url, cached.value.title);
					if (found) return refuseBanned(found, cached.value.title);
					if (longFor(cached.value.durationInSec)) return refuseLong(cached.value.title, cached.value.url);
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
					// The best hit that may be played here
					const playable = (video: YouTubeVideo) => !bannedFor(video.url, video.title) && !longFor(video.durationInSec);
					const pick = query.find(playable);
					if (!pick) {
						const banned = bannedFor(query[0].url, query[0].title);
						return banned ? refuseBanned(banned, query[0].title) : refuseLong(query[0].title, query[0].url);
					}
					client.cache.set(input, pick, "video");
					resultUrl = pick.url;
					resultTitle = pick.title;
					searchResults = query.filter(playable);
				}
				player.addToQueue(resultUrl, false, next ? 0 : undefined, true, by);
				alternatives = { results: searchResults, chosenUrl: resultUrl };
			}

			added = true;
			if (resultTitle) {
				reportFound(interaction, { title: resultTitle, queued: player.busy, next });
			}

			// start playing if the player is not playing
			if (!player.busy) {
				const { generation } = player;
				let answered = async () => {};
				try {
					const item = player.shiftQueue();
					const videoUrl = item?.url;
					if (!videoUrl) {
						player.startFailed(interaction.user.id);
						return interaction.editReply(
							misc.errorMessageObj(language),
						);
					}
					const loading = player.load(
						{ ...item, title: item.title ?? (videoUrl === resultUrl ? resultTitle : undefined) },
						{ force, told: true },
					);
					answered = followLoading(player, language, (content) =>
						interaction.editReply({ content, flags: ["SuppressEmbeds"], allowedMentions: { parse: [] } }),
					);
					const data = await loading;
					// Not announced in the channel: the reply below says why.
					// Before anything else is waited for: a stop in between would miss it
					const started = data && player.playResource(data, false, false);
					const refusal = player.lastRefusal;
					await answered();
					if (!data) {
						player.startFailed(interaction.user.id);
						return interaction.editReply(
							misc.errorMessageObj(language),
						);
					}
					if (!started) {
						const found = bannedFor(videoUrl, data.title);
						if (found) return refuseBanned(found, data.title);
						player.startFailed(interaction.user.id);
						if (!refusal) return interaction.editReply(misc.errorMessageObj(language));
						// The playlist's other songs stay queued and play on from here
						const rest =
							isPlaylist(input) && player.queue.length
								? `\n${languageText("song_refused_playlist_rest", language)}`
								: "";
						return interaction.editReply({
							content: refusal + rest + banNote,
							flags: ["SuppressEmbeds"],
							allowedMentions: { parse: [] },
						});
					}
					if (!resultTitle) {
						reportFound(interaction, { title: data.title, queued: false, next });
					}

					await interaction.editReply({
						content:
							languageText("playing_display", language, {
								title: data.title,
								url: videoUrl,
							}) + banNote + musicNote,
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
					await answered();
					if (e instanceof LoadDropped) {
						// Skipped or stopped on the way, or another song went first
						const stopped = player.generation !== generation;
						await interaction.editReply({
							content:
								languageText(e.queued ? "add_to_queue_next" : "loading_dropped", language, {
									title: resultTitle ?? resultUrl,
									url: resultUrl,
								}) + (stopped ? "" : banNote + musicNote),
							flags: ["SuppressEmbeds"],
						});
						// The link's other songs still come, unless the queue was stopped
						if (!stopped) laterSongs?.();
						return;
					}
					log.error("/play could not start the song", { guild: interaction.guildId, error: e });
					// Nothing started (a no-op once the track is playing)
					player.startFailed(interaction.user.id);
					return interaction.editReply(languageText("error", language));
				}
			}

			// respond to interaction
			const baseText = queuedList
				? "playlist_add_to_queue"
				: "add_to_queue";
			const title =
				resultTitle ??
				(await getVideoInfo(resultUrl).catch(() => null))?.video_details
					.title ??
				input;
			const reply = await interaction.editReply({
				content: languageText(
					next ? `${baseText}_next` : baseText,
					language,
					{
						title,
						url: resultUrl,
					},
				) + banNote + musicNote,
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
		} finally {
			if (!added) unmark();
		}
	},
} as Command<SlashCommandBuilder>;
