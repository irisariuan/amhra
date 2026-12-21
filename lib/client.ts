import { memberLanguage } from "./serverSetting";
import chalk from "chalk";
import {
	type ContextMenuCommandBuilder,
	Events,
	GatewayIntentBits,
	type GuildMember,
	MessageFlags,
	type SlashCommandBuilder,
} from "discord.js";
import { loadCommands } from "./core";
import { CustomClient } from "./custom";
import { event } from "./server/event";
import { findLoadingEmojis } from "./loadingEmoji";
import { dcb, globalApp, misc } from "./misc";
import { languageText, parseLocale } from "./language";
import { recordUsage } from "./usageHistory";
import { scopeOf, withVoiceScope } from "./fleet/scope";
import { applyMainPresence } from "./botProfile";
import { commandRefusal, guildMemberOf, logBlockRefused } from "./moderation";
import { bindModLog } from "./modLog";
import { memberBlockFor } from "./memberBlock";
import { needsAgreement, onTermsAgree, onVoiceAgree, TERMS_AGREE_ID, termsGate, VOICE_AGREE_ID } from "./agreementNotice";

export const client = new CustomClient({
	// Every confirmation goes through message components, so no reaction
	// intent is needed. Guild messages are for the ones that mention the bot
	// (lib/mention), whose content Discord sends without the message content
	// intent. That one, for plain messages naming the bot, is added before
	// login only where the developer portal allows it, since Discord refuses
	// the login otherwise (lib/mention/messageContent.ts).
	intents: [
		GatewayIntentBits.GuildVoiceStates,
		GatewayIntentBits.Guilds,
		GatewayIntentBits.GuildMessages,
	],
});

// import commands
let commands = loadCommands<SlashCommandBuilder>("slash");
let contextCommands = loadCommands<ContextMenuCommandBuilder>("context");

client.on(Events.ClientReady, (ready) => {
	bindModLog(ready);
	dcb.log(`Logged in as ${client.user?.tag}!`);
	void findLoadingEmojis(ready);
	dcb.log(`Loaded commands ${Array.from(commands.keys()).join(", ")}`);
	dcb.log(
		`Loaded context commands ${Array.from(contextCommands.keys()).join(", ")}`,
	);
});

// The status and activity chosen on the dashboard, on every fresh login and
// after a resume, so a change made while the connection was down still lands.
// A hand-broken data/botPresence.json is logged, not thrown inside the listener.
const restorePresence = () => {
	try {
		applyMainPresence(client);
	} catch (error) {
		globalApp.err("Failed to restore the bot's presence: ", error);
	}
};
client.on(Events.ShardReady, restorePresence);
client.on(Events.ShardResume, restorePresence);

client.on(Events.InteractionCreate, async (interaction) => {
	const language = memberLanguage(interaction.locale, interaction.guildId, interaction.user.id);
	// The voice channel notice's button: agreeing to the terms, for voice commands
	if (interaction.isButton() && interaction.customId === VOICE_AGREE_ID) {
		await onVoiceAgree(interaction, language);
		return;
	}
	if (interaction.isButton() && interaction.customId === TERMS_AGREE_ID) {
		await onTermsAgree(interaction, language);
		return;
	}
	// Their first command waits until they agree to the terms
	if (
		(interaction.isChatInputCommand() || interaction.isUserContextMenuCommand()) &&
		needsAgreement(interaction.user.id, interaction.commandName)
	) {
		await interaction.reply({ ...termsGate(language), flags: MessageFlags.Ephemeral }).catch(() => {});
		return;
	}
	if (interaction.isAutocomplete()) {
		const command = commands.get(interaction.commandName);
		try {
			await withVoiceScope(scopeOf(interaction), () =>
				command?.autocomplete?.({ interaction, client, language }),
			);
		} catch (e) {
			globalApp.err(e);
		}
		// Discord keeps the spinner up until it gets an answer, so one that
		// failed or was never given still gets an empty list.
		if (!interaction.responded) await interaction.respond([]).catch(() => {});
		return;
	}
	// A member blocked from the bot, or a command outside the server's music
	// channels, is turned away here, before any command runs (lib/moderation.ts)
	if (interaction.isUserContextMenuCommand() || interaction.isChatInputCommand()) {
		const refusal = commandRefusal(
			interaction.guildId,
			interaction.user.id,
			interaction.commandName,
			language,
			// The channel by its id, which is there even when the channel is not cached
			interaction.channelId
				? {
						id: interaction.channelId,
						parentId: interaction.channel && "parentId" in interaction.channel ? interaction.channel.parentId : null,
					}
				: null,
			guildMemberOf(interaction.guild, interaction.user),
			interaction.guild,
		);
		if (refusal) {
			if (memberBlockFor(interaction.guildId, interaction.user.id)) {
				logBlockRefused(interaction.guildId, interaction.user.id, interaction.commandName);
			}
			await interaction
				.reply({ content: refusal, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } })
				.catch(() => {});
			return;
		}
	}
	if (interaction.isUserContextMenuCommand()) {
		const command = contextCommands.get(interaction.commandName);
		if (!command) {
			globalApp.important(
				`Command not implemented: ${interaction.commandName}`,
			);
			await interaction.reply(
				languageText("command_not_implemented", language),
			);
			return;
		}
		try {
			dcb.log(
				`${misc.createFormattedName((interaction.targetMember || interaction.targetUser || interaction.member) as GuildMember)} called context command ${chalk.bgGray.whiteBright(interaction.commandName)}`,
			);
			recordUsage(interaction.user.id, {
				kind: "context",
				name: interaction.commandName,
				guildId: interaction.guildId ?? undefined,
			});
			await withVoiceScope(scopeOf(interaction), () =>
				command.execute({
					interaction,
					client,
					language,
				}),
			);
		} catch (e) {
			globalApp.err(e);
			await interaction
				.reply(misc.errorMessageObj(language))
				.catch(async () => {
					await interaction
						.editReply(misc.errorMessageObj(language))
						.catch(async () => {
							await interaction
								.followUp(misc.errorMessageObj(language))
								.catch(() => {
									globalApp.err("Cannot send error message");
								});
						});
				});
		}
	}
	if (interaction.isChatInputCommand()) {
		const command = commands.get(interaction.commandName);
		if (!command) {
			globalApp.important(
				`Command not implemented: ${interaction.commandName}`,
			);
			await interaction.reply(
				languageText("command_not_implemented", language),
			);
			return;
		}
		try {
			dcb.log(
				`${misc.createFormattedName(interaction.member as GuildMember)} called command ${chalk.bgGray.whiteBright(interaction.commandName)}`,
			);
			recordUsage(interaction.user.id, {
				kind: "slash",
				name: interaction.commandName,
				guildId: interaction.guildId ?? undefined,
			});
			await withVoiceScope(scopeOf(interaction), () =>
				command.execute({
					interaction,
					client,
					language,
				}),
			);
		} catch (e) {
			globalApp.err(e);
			await interaction
				.reply(misc.errorMessageObj(language))
				.catch(async () => {
					await interaction
						.editReply(misc.errorMessageObj(language))
						.catch(async () => {
							await interaction
								.followUp(misc.errorMessageObj(language))
								.catch(() => {
									globalApp.err("Cannot send error message");
								});
						});
				});
		}
	}
});

/** A slash command by name, as currently loaded. */
export function slashCommand(name: string) {
	return commands.get(name);
}

client.on(Events.ShardError, (e) => {
	dcb.log(`Shard Error: ${e}`);
});

event.on("reloadCommands", () => {
	globalApp.important("Reloading commands");
	try {
		commands = loadCommands("slash");
		contextCommands = loadCommands("context");
	} catch (e) {
		globalApp.err(e);
	}
	globalApp.important("Reloaded commands");
});
