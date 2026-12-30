import { SlashCommandBuilder } from "discord.js";
import { reviewAhead } from "../../lib/aiReview";
import { callerKey, getAudioPlayer, queueAt } from "../../lib/voice/core";
import type { CustomAudioPlayer } from "../../lib/custom";
import type { Command } from "../../lib/interaction";
import { languageText } from "../../lib/language";
import { indexChoices } from "../../lib/autocompletePlan";
import { noteSeen, placeNow } from "../../lib/voice/seenList";
import { queueOf, queueOption, respondQueues, typingQueue } from "../../lib/voice/queueOption";
import { djRefused, guildMemberOf } from "../../lib/moderation";

/** This queue's name among the lists people are shown. */
const listOf = (player: CustomAudioPlayer) => `queue:${player.voiceKey}:${player.queueId}`;

export default {
	data: new SlashCommandBuilder()
		.setName("remove")
		.setDescription("Remove a song from queue")
		.addIntegerOption((opt) =>
			opt
				.setName("index")
				.setDescription("Index of the item you would like to remove")
				.setMinValue(1)
				.setRequired(true)
				.setAutocomplete(true),
		)
		.addIntegerOption(queueOption("The queue to remove it from, 1 if left empty")),
	async autocomplete({ interaction, client, language }) {
		if (typingQueue(interaction)) return respondQueues(interaction, client, language);
		// Looked up directly: getAudioPlayer would also rebind the player's
		// channel and language, which only a real command should do.
		const queue = queueOf(interaction) ?? 1;
		const player = interaction.guildId
			? queueAt(client, callerKey(interaction.guildId), queue)
			: undefined;
		// Cached titles only: Discord drops an answer that takes over three
		// seconds, too short to look up every song in a long queue.
		const labels = (player?.queue ?? []).map(
			(item) => client.cache.getUrl(item.url)?.value?.title || item.url,
		);
		if (player) noteSeen(interaction.user.id, listOf(player), player.queue.map((item) => item.url));
		return interaction.respond(indexChoices(labels, interaction.options.getFocused()));
	},
	async execute({ interaction, client, language }) {
		if (!interaction.guildId)
			return await interaction.reply({
				content: languageText("server_only_command", language),
			});

		const player = getAudioPlayer(
			client,
			interaction.guildId,
			interaction.channel,
			language,
			{ createPlayer: false, queue: queueOf(interaction) },
		);
		const asked = interaction.options.getInteger("index", true);
		if (!player) {
			await interaction.reply({
				content: languageText("not_playing", language),
			});
			return;
		}
		// The queue may have moved since they were shown it
		const index = placeNow(interaction.user.id, listOf(player), asked - 1, player.queue.map((item) => item.url)) + 1;
		if (index === 0 && asked >= 1)
			return await interaction.reply({ content: languageText("remove_gone", language) });
		// Voice and @mentions pass the number as said, without the slash option's minimum
		if (index < 1 || index > player.queue.length)
			return await interaction.reply({
				content: languageText("queue_index_overflow", language),
			});
		// Where only DJs manage the queue, others take out only their own songs
		const target = player.queue[index - 1];
		if (
			target.by !== interaction.user.id &&
			djRefused(interaction.guildId, guildMemberOf(interaction.guild, interaction.user))
		) {
			return interaction.reply({ content: languageText("dj_only_remove", language) });
		}
		const removed = player.queue.splice(index - 1, 1)[0];
		player.prefetchRadio();
		reviewAhead(player);
		const videoDetail = client.cache.getUrl(removed.url)?.value;
		if (videoDetail?.title)
			return interaction.reply({
				content: languageText("remove_queue_detail", language, {
					title: videoDetail.title,
					removed: removed.url,
				}),
			});
		return interaction.reply({
			content: languageText("remove_queue", language, {
				removed: removed.url,
			}),
		});
	},
} as Command<SlashCommandBuilder>;
