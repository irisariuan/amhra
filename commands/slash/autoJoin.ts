import { InteractionContextType, MessageFlags, SlashCommandBuilder } from "discord.js";
import { type Command } from "../../lib/interaction";
import { languageText } from "../../lib/language";
import { dcb } from "../../lib/misc";
import { setGuildSetting } from "../../lib/guildSetting";
import { refusal } from "../../lib/serverAccess";
import { serverValue } from "../../lib/serverSetting";

export default {
	data: new SlashCommandBuilder()
		.setName("autojoin")
		.setDescription("Join a voice channel when someone joins one, if not in another")
		.addBooleanOption((option) =>
			option
				.setName("enabled")
				.setDescription("Follow members into voice channels")
				.setRequired(true),
		)
		// Shown to everyone, and checked when run: the server's administrators
		// may, and so may roles they gave the Voice chunk, which Discord's own
		// default permissions could not express.
		.setContexts(InteractionContextType.Guild),
	async execute({ interaction, language }) {
		if (!interaction.guild)
			return await interaction.reply({
				content: languageText("server_only_command", language),
			});

		const member = await interaction.guild.members.fetch(interaction.user.id);
		const refused = await refusal(member, "autoJoin");
		if (refused)
			return await interaction.reply({
				content: languageText(
					refused === "locked" ? "setting_locked" : "settings_no_permission",
					language,
				),
				flags: MessageFlags.Ephemeral,
			});

		const enabled = interaction.options.getBoolean("enabled", true);
		if ((serverValue(interaction.guild.id, "autoJoin") ?? false) === enabled) {
			return await interaction.reply({
				content: languageText(
					enabled ? "auto_join_already_on" : "auto_join_already_off",
					language,
				),
			});
		}
		setGuildSetting(interaction.guild.id, { autoJoin: enabled });
		dcb.log(
			`(Guild ID: ${interaction.guild.id}) Auto-join turned ${enabled ? "on" : "off"}`,
		);
		await interaction.reply({
			content: languageText(enabled ? "auto_join_on" : "auto_join_off", language),
		});
	},
} as Command<SlashCommandBuilder>;
