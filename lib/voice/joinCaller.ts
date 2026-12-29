import type { CommandInteraction } from "discord.js";
import type { CustomClient } from "../custom";
import type { Language } from "../interaction";
import { languageText } from "../language";
import { misc } from "../misc";
import { bringBot } from "./bringBot";

/** /join and the right-click Join: bring a bot to the caller's channel, a helper if the main one is busy elsewhere. */
export async function joinCaller({
	interaction,
	client,
	language,
}: {
	interaction: CommandInteraction;
	client: CustomClient;
	language: Language;
}) {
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

	const brought = await bringBot(client, interaction.member.voice.channel, {
		language,
		textChannel: interaction.channel,
		beforeWait: () => interaction.deferReply(),
	});
	const content = languageText(
		!("refused" in brought)
			? "joined_voice"
			: ({ busy: "already_connected", "no-voice": "voice_unavailable", "no-helper": "no_free_helper" } as const)[brought.refused],
		language,
	);
	return interaction.deferred ? interaction.editReply(content) : interaction.reply({ content });
}
