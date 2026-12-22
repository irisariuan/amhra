import type { Command } from "../../lib/interaction";

import { SlashCommandBuilder } from "discord.js";
import { joinVoice, getAudioPlayer, getConnection, needsHelper } from "../../lib/voice/core";
import { helperConnectionIn } from "../../lib/voice/native";
import { callHelper, claimHelper, helperAvailable } from "../../lib/voice/alwaysOn";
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
			helperAvailable(client, interaction.guild.id, interaction.member.voice.channel.id)
		) {
			await interaction.deferReply();
			try {
				await callHelper(client, interaction.member.voice.channel);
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
			claimHelper(interaction.guild.id, interaction.member.voice.channel.id);
			getAudioPlayer(client, interaction.guildId, interaction.channel, language);
			return interaction.reply({
				content: languageText("joined_voice", language),
			});
		} else if (existingPlayer) {
			existingConnection?.destroy();
			const newConnection = joinVoice(
				interaction.member.voice.channel,
				interaction.guild,
			);
			newConnection.subscribe(existingPlayer);
			return interaction.reply({
				content: languageText("joined_voice", language),
			});
		}
		const connection = joinVoice(
			interaction.member.voice.channel,
			interaction.guild,
		);
		if (!connection) return;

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
