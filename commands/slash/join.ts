import type { Command } from "../../lib/interaction";

import { SlashCommandBuilder } from "discord.js";
import { joinVoice, getAudioPlayer, getConnection, needsHelper } from "../../lib/voice/core";
import { helperConnectionIn, helperJoinPending, joinHelperVoice } from "../../lib/voice/native";
import { runningFleet } from "../../lib/fleet/fleet";
import { dcb } from "../../lib/misc";
import { misc } from "../../lib/misc";
import { languageText } from "../../lib/language";

export default {
	data: new SlashCommandBuilder()
		.setName("join")
		.setDescription("Join the voice channel"),
	async execute({ interaction, client, language }) {
		if (
			!interaction.guild ||
			!interaction.inGuild() ||
			!("voice" in interaction.member)
		) {
			return interaction.reply(misc.errorMessageObj(language));
		}

		if (!interaction.member.voice.channel) {
			return interaction.reply({
				content: languageText("user_not_in_voice", language),
			});
		}

		// The main bot is busy in another channel: send a helper bot here.
		if (
			needsHelper(interaction.guild, interaction.member.voice.channel.id) &&
			(runningFleet()?.hasFreeHelper(interaction.guild.id) ||
				helperJoinPending(interaction.guild.id, interaction.member.voice.channel.id))
		) {
			await interaction.deferReply();
			try {
				await joinHelperVoice(interaction.member.voice.channel);
			} catch {
				return interaction.editReply(languageText("no_free_helper", language));
			}
			getAudioPlayer(client, interaction.guildId, interaction.channel, language);
			return interaction.editReply(languageText("joined_voice", language));
		}

		const existingPlayer = getAudioPlayer(
			client,
			interaction.guildId,
			null,
			language,
			{ createPlayer: false },
		);
		const existingConnection = getConnection(interaction.guild.id);
		if (
			existingConnection &&
			existingPlayer &&
			(existingPlayer.isPlaying || existingPlayer.queue.length > 0)
		) {
			return interaction.reply({
				content: languageText("already_connected", language),
			});
		} else if (
			helperConnectionIn(
				interaction.guild.id,
				interaction.member.voice.channel.id,
			)
		) {
			// An idle helper already sits here: keep it.
			getAudioPlayer(client, interaction.guildId, interaction.channel, language);
			return interaction.reply({
				content: languageText("joined_voice", language),
			});
		} else if (existingPlayer) {
			existingConnection?.destroy();
			dcb.log("Destroyed existing connection");
			const newConnection = joinVoice(
				interaction.member.voice.channel,
				interaction.guild,
			);
			newConnection.subscribe(existingPlayer);
			dcb.log("Joined voice channel");
			return interaction.reply({
				content: languageText("joined_voice", language),
			});
		}
		dcb.log("Joined voice");
		const connection = joinVoice(
			interaction.member.voice.channel,
			interaction.guild,
		);
		if (!connection) return;

		dcb.log("Created Player");
		const player = getAudioPlayer(
			client,
			interaction.guildId,
			interaction.channel,
			language,
		);
		if (!player) return;
		connection.subscribe(player);

		await interaction.reply({
			content: languageText("joined_voice", language),
		});
	},
} as Command<SlashCommandBuilder>;
