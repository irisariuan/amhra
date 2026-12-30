import { MessageFlags, SlashCommandBuilder, type SlashCommandIntegerOption } from "discord.js";
import { type Command, type Language } from "../../lib/interaction";
import { languageText } from "../../lib/language";
import { misc } from "../../lib/misc";
import { logger } from "../../lib/log/logger";
import { searchYouTube, type YouTubeVideo } from "../../lib/youtube";
import {
	callerKey,
	ensureVoiceConnection,
	getAudioPlayer,
	getBotVoiceChannel,
	getConnection,
	queueAt,
	serverQueues,
	isPlaylist,
	isVideo,
	timeFormat,
} from "../../lib/voice/core";
import { indexChoices } from "../../lib/autocompletePlan";
import { botForCaller } from "../../lib/voice/callerBot";
import {
	isFull,
	mixTracks,
	queueOnTrack,
	removeSong,
	removeTrack,
	setTrackGap,
	setTrackLoop,
	setTrackVolume,
	skipTrack,
	trackAt,
	trackVolume,
} from "../../lib/voice/mix";
import { MAX_GAP_MS } from "../../lib/voice/queuePlan";
import type { CustomAudioPlayer } from "../../lib/custom";
import { offerTrackAlternatives } from "../../lib/voice/searchPick";
import { QUEUE_OPTION, queueOf, queueOption, respondQueues } from "../../lib/voice/queueOption";
import { noteSeen, placeNow } from "../../lib/voice/seenList";
import { addAllowance, cappedVolume, djRefused, guildMemberOf, memberIsDj, noteAdded } from "../../lib/moderation";

const log = logger("commands");

/** Songs shown under each track by `/mix list`, so a long queue fits a message. */
const LIST_QUEUE_SHOWN = 5;

/** Which mix track: a queue past the first, by its number. */
const trackOption = (description: string, required: boolean) => (opt: SlashCommandIntegerOption) =>
	queueOption(description)(opt).setMinValue(2).setRequired(required);

const TRACK = "The queue's number, 2 and up, as /mix list shows it";

/** This queue's name among the lists people are shown. */
const listOf = (track: CustomAudioPlayer) => `queue:${track.voiceKey}:${track.queueId}`;

export default {
	data: new SlashCommandBuilder()
		.setName("mix")
		.setDescription("Play queues on top of queue 1, each with its own songs and volume")
		.addSubcommand((sub) =>
			sub
				.setName("add")
				.setDescription("Queue a song on a mixed-in queue, or start a new queue with it")
				.addStringOption((opt) =>
					opt
						.setName("search")
						.setDescription("A video link or a search on YouTube")
						.setRequired(true),
				)
				.addIntegerOption(
					trackOption("The queue to put it on, 2 and up; a new queue if left empty", false),
				)
				.addNumberOption((opt) =>
					opt
						.setName("volume")
						.setDescription("The queue's volume (0-500), 100 for a new one if left empty")
						.setMinValue(0)
						.setMaxValue(500),
				)
				.addNumberOption((opt) =>
					opt
						.setName("gap")
						.setDescription("Seconds of silence between the queue's songs, 0 for a new one if left empty")
						.setMinValue(0)
						.setMaxValue(MAX_GAP_MS / 1000),
				),
		)
		.addSubcommand((sub) =>
			sub
				.setName("remove")
				.setDescription("Remove a mixed-in queue, or one song from it")
				.addIntegerOption(trackOption(TRACK, true))
				.addIntegerOption((opt) =>
					opt
						.setName("song")
						.setDescription("The song's place in the queue; the whole queue if left empty")
						.setMinValue(1)
						.setAutocomplete(true),
				),
		)
		.addSubcommand((sub) =>
			sub
				.setName("skip")
				.setDescription("Move a mixed-in queue on to its next song now")
				.addIntegerOption(trackOption(TRACK, true)),
		)
		.addSubcommand((sub) =>
			sub
				.setName("volume")
				.setDescription("Set the volume of a mixed-in queue")
				.addIntegerOption(trackOption(TRACK, true))
				.addNumberOption((opt) =>
					opt
						.setName("volume")
						.setDescription("Its volume (0-500)")
						.setMinValue(0)
						.setMaxValue(500)
						.setRequired(true),
				),
		)
		.addSubcommand((sub) =>
			sub
				.setName("gap")
				.setDescription("Set how long a mixed-in queue waits between its songs")
				.addIntegerOption(trackOption(TRACK, true))
				.addNumberOption((opt) =>
					opt
						.setName("seconds")
						.setDescription("Seconds of silence between songs")
						.setMinValue(0)
						.setMaxValue(MAX_GAP_MS / 1000)
						.setRequired(true),
				),
		)
		.addSubcommand((sub) =>
			sub
				.setName("loop")
				.setDescription("Have a mixed-in queue loop")
				.addIntegerOption(trackOption(TRACK, true))
				.addBooleanOption((opt) =>
					opt.setName("enabled").setDescription("On or off; toggles if left empty"),
				),
		)
		.addSubcommand((sub) =>
			sub
				.setName("main")
				.setDescription("Set queue 1's own volume within the mix")
				.addNumberOption((opt) =>
					opt
						.setName("volume")
						.setDescription("Its volume (0-500)")
						.setMinValue(0)
						.setMaxValue(500)
						.setRequired(true),
				),
		)
		.addSubcommand((sub) =>
			sub.setName("list").setDescription("Show the mixed-in queues and what each has queued"),
		),
	async autocomplete({ interaction, client, language }) {
		const guildId = interaction.guildId;
		const focused = interaction.options.getFocused(true);
		if (focused.name === "song") {
			const track = guildId ? trackAt(callerKey(guildId), queueOf(interaction) ?? 0) : undefined;
			const labels = (track?.queue ?? []).map((song) => song.title ?? song.url);
			if (track) noteSeen(interaction.user.id, listOf(track), track.queue.map((song) => song.url));
			return interaction.respond(indexChoices(labels, String(focused.value)));
		}
		return respondQueues(interaction, client, language, {
			mixOnly: true,
			offerNew: interaction.options.getSubcommand(false) === "add",
		});
	},
	async execute({ interaction, client, language }) {
		if (!interaction.guild)
			return await interaction.reply({
				content: languageText("server_only_command", language),
			});
		const guildId = interaction.guild.id;
		const subcommand = interaction.options.getSubcommand(true);

		if (subcommand === "list") {
			const key = callerKey(guildId);
			return interaction.reply({
				content: listText(key, queueAt(client, key)?.mainVolume ?? 100, language),
				flags: ["SuppressEmbeds"],
			});
		}

		// Everything else changes what the channel hears, so the same voice
		// checks as /volume apply.
		if (
			!interaction.member ||
			!("voice" in interaction.member) ||
			!interaction.member.voice.channel
		)
			return await interaction.reply({
				content: languageText("user_not_in_voice", language),
			});
		const member = guildMemberOf(interaction.guild, interaction.user);
		if (subcommand === "add") {
			const bot = botForCaller(client, interaction.guild, interaction.member.voice.channel, language);
			if ("refusal" in bot) return await interaction.reply({ content: bot.refusal });
			// Which bot's mix: nothing is mixed yet on a helper still to come
			const key = bot.wantsHelper ? null : callerKey(guildId);
			// The server's queue limit and wait between songs, as for /play (lib/moderation.ts)
			const allowance = addAllowance(
				guildId,
				interaction.user.id,
				memberIsDj(member),
				serverQueues(client, guildId),
				language,
			);
			if ("refusal" in allowance) {
				return interaction.reply({ content: allowance.refusal, allowedMentions: { parse: [] } });
			}
			const input = interaction.options.getString("search", true);
			const asked = interaction.options.getNumber("volume");
			// Held under the server's cap, as /volume is
			const volume = asked === null ? null : cappedVolume(guildId, asked);
			const gap = interaction.options.getNumber("gap");
			// A number that is not a queue yet starts one under it
			const number = queueOf(interaction) ?? undefined;
			const track = number === undefined || !key ? undefined : trackAt(key, number);
			if (isPlaylist(input))
				return interaction.reply(languageText("mix_video_only", language));
			// Changing an existing queue's volume or gap is a DJ's, as /mix volume and /mix gap are
			if (track && (volume !== null || gap !== null) && djRefused(guildId, guildMemberOf(interaction.guild, interaction.user))) {
				return interaction.reply({ content: languageText("dj_only_command", language) });
			}
			if (!track && key && isFull(key))
				return interaction.reply(languageText("mix_full", language));

			await interaction.deferReply();
			if (!(await bot.bring()))
				return interaction.editReply(languageText("no_free_helper", language));
			// Joined before the download, so the voice handshake and the
			// fetch overlap instead of queueing behind each other.
			const connection = ensureVoiceConnection(interaction);
			const player = getAudioPlayer(client, guildId, interaction.channel, language);
			if (!connection || !player)
				return interaction.editReply(misc.errorMessageObj(language));

			let url = input;
			// Kept so the user can switch to another hit afterwards
			let searchResults: YouTubeVideo[] = [];
			if (!isVideo(input)) {
				searchResults = await player.whileAdding(searchYouTube(input));
				if (!searchResults[0])
					return interaction.editReply(languageText("mix_not_found", language));
				url = searchResults[0].url;
			}
			const result = await queueOnTrack(player, url, {
				track,
				volume: volume ?? undefined,
				gapMs: gap === null ? undefined : gap * 1000,
				channel: interaction.channel,
				number,
				by: interaction.user.id,
			});
			if ("error" in result) {
				return interaction.editReply(
					result.error === "full"
						? languageText("mix_full", language)
						: result.error === "queue_full"
							? languageText("mix_queue_full", language)
							: result.error === "left"
								? languageText("not_connected", language)
								: languageText("mix_not_found", language),
				);
			}
			noteAdded(guildId, interaction.user.id);
			// Given for an existing track, they change it
			// (one someone else started meanwhile, only for a DJ where those are kept to DJs)
			if (!result.created && (track || !djRefused(guildId, member))) {
				if (volume !== null) setTrackVolume(result.track, volume);
				if (gap !== null) setTrackGap(result.track, gap * 1000);
			}
			const trackNumber = result.track.queueId;
			const queuedAt = result.track.queue.indexOf(result.song);
			const playsNow = !result.track.busy && queuedAt === 0;
			log.info(`Queued ${result.song.url} on queue ${result.track.queueId}`, { guild: guildId });
			const reply = await interaction.editReply({
				content: languageText(
					result.created ? "mix_added_track" : playsNow ? "mix_playing_on" : "mix_queued",
					language,
					{
						title: result.song.title ?? result.song.url,
						url: result.song.url,
						track: trackNumber,
						volume: trackVolume(result.track),
						position: queuedAt + 1,
					},
				),
				flags: ["SuppressEmbeds"],
			});
			await offerTrackAlternatives({
				interaction,
				language,
				track: result.track,
				song: result.song,
				results: searchResults,
				// The search's URL rather than the song's, which is the
				// video's canonical form and may not match it
				chosenUrl: url,
			});
			return reply;
		}

		const botVoiceChannel = getBotVoiceChannel(interaction.guild, client);
		if (
			botVoiceChannel &&
			getConnection(guildId) &&
			interaction.member.voice.channel.id !== botVoiceChannel.id
		) {
			return await interaction.reply({
				content: languageText("not_same_voice", language),
			});
		}
		const key = callerKey(guildId);
		if (!getConnection(guildId))
			return interaction.reply({
				content: languageText("not_connected", language),
			});

		// The rest change what everyone hears: where only DJs may, only DJs do.
		// Taking out a song of their own is the one thing left to everyone.
		const from = subcommand === "remove" ? trackAt(key, interaction.options.getInteger(QUEUE_OPTION, true)) : undefined;
		const songAsked = subcommand === "remove" ? interaction.options.getInteger("song") : null;
		// From 0; the queue may have moved since they were shown it
		const songAt =
			from && songAsked !== null
				? placeNow(interaction.user.id, listOf(from), songAsked - 1, from.queue.map((song) => song.url))
				: null;
		const ownSong = from !== undefined && songAt !== null && from.queue[songAt]?.by === interaction.user.id;
		if (!ownSong && djRefused(guildId, member)) {
			return interaction.reply({
				content: languageText(
					subcommand === "remove" && interaction.options.getInteger("song") !== null ? "dj_only_remove" : "dj_only_command",
					language,
				),
			});
		}

		if (subcommand === "main") {
			const volume = cappedVolume(guildId, interaction.options.getNumber("volume", true));
			getAudioPlayer(client, guildId, interaction.channel, language)?.setMainVolume(volume);
			return interaction.reply(languageText("mix_main_set", language, { volume }));
		}

		const index = interaction.options.getInteger(QUEUE_OPTION, true);
		const track = trackAt(key, index);
		if (!track)
			return interaction.reply(languageText("mix_no_track", language, { index }));

		switch (subcommand) {
			case "remove": {
				if (songAt === null || songAsked === null) {
					removeTrack(track);
					return interaction.reply(languageText("mix_track_removed", language, { track: index }));
				}
				const removed = removeSong(track, songAt);
				if (!removed)
					return interaction.reply(
						languageText("mix_no_song", language, { track: index, index: songAsked }),
					);
				return interaction.reply({
					content: languageText("mix_song_removed", language, {
						title: removed.title ?? removed.url,
						url: removed.url,
						track: index,
					}),
					flags: ["SuppressEmbeds"],
				});
			}
			case "skip": {
				if (!track.busy && !track.queue.length)
					return interaction.reply(languageText("mix_skip_nothing", language, { track: index }));
				skipTrack(track);
				return interaction.reply(languageText("mix_skipped", language, { track: index }));
			}
			case "gap": {
				const seconds = interaction.options.getNumber("seconds", true);
				setTrackGap(track, seconds * 1000);
				return interaction.reply(
					languageText("mix_gap_set", language, { track: index, seconds: track.gapMs / 1000 }),
				);
			}
			case "loop": {
				const loop = interaction.options.getBoolean("enabled") ?? !track.customSetting.looping;
				if (!setTrackLoop(track, loop))
					return interaction.reply({
						content: languageText("setting_locked", language),
						flags: MessageFlags.Ephemeral,
					});
				return interaction.reply(
					languageText(loop ? "mix_loop_on" : "mix_loop_off", language, { track: index }),
				);
			}
		}

		// volume
		const volume = cappedVolume(guildId, interaction.options.getNumber("volume", true));
		setTrackVolume(track, volume);
		return interaction.reply(languageText("mix_volume_set", language, { track: index, volume }));
	},
} as Command<SlashCommandBuilder>;

/** Every track of the bot named `key`, what it is playing and the start of its queue. */
function listText(key: string, mainVolume: number, language: Language) {
	const tracks = mixTracks(key);
	const lines = [languageText("mix_main_volume", language, { volume: mainVolume })];
	if (!tracks.length) lines.push(languageText("mix_empty", language));
	tracks.forEach((track) => {
		lines.push("", trackHeader(track, track.queueId, language));
		lines.push(trackState(track, language));
		track.queue.slice(0, LIST_QUEUE_SHOWN).forEach((song, at) =>
			lines.push(
				languageText("mix_track_queue_item", language, {
					index: at + 1,
					title: song.title ?? song.url,
					url: song.url,
				}),
			),
		);
		const more = track.queue.length - LIST_QUEUE_SHOWN;
		if (more > 0) lines.push(languageText("mix_track_queue_more", language, { count: more }));
	});
	return lines.join("\n");
}

function trackHeader(track: CustomAudioPlayer, index: number, language: Language) {
	const header = languageText("mix_track_header", language, {
		index,
		volume: trackVolume(track),
		gap: track.gapMs / 1000,
	});
	return track.customSetting.looping ? `${header}${languageText("mix_track_looping", language)}` : header;
}

function trackState(track: CustomAudioPlayer, language: Language) {
	const playing = track.isPlaying ? track.nowPlaying : null;
	if (playing) {
		const position = Math.floor((track.getCurrentSongPosition() ?? 0) / 1000);
		const seconds = playing.details.durationInSec;
		const length = seconds ? `/${timeFormat(seconds)}` : "";
		return languageText("mix_track_playing", language, {
			title: playing.title,
			url: playing.url,
			time: `${timeFormat(position)}${length}`,
		});
	}
	const due = track.dueInMs();
	if (due !== null)
		return languageText("mix_track_waiting", language, { seconds: Math.ceil(due / 1000) });
	return languageText("mix_track_silent", language);
}
