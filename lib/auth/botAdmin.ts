import type { Account } from "@prisma/client";
import type { ChatInputCommandInteraction } from "discord.js";
import type { Language } from "../interaction";
import { languageText } from "../language";
import { getAccountByDiscordId } from "./discord";
import { BOT_ADMIN_DENIAL_LABEL, botAdminDenial } from "./botAdminPlan";

/**
 * Lets an operator-only slash command through only for a Discord user whose
 * linked Amhra account has the Admin bit (see botAdminDenial). Anyone else gets
 * a private reply saying why, and null back, so the command can stop there:
 *
 *     const account = await requireBotAdmin(interaction, language);
 *     if (!account) return;
 *
 * A failed account lookup counts as "not linked": when the database cannot be
 * reached, the safe answer to "is this person an operator?" is no.
 */
export async function requireBotAdmin(
	interaction: ChatInputCommandInteraction,
	language: Language,
): Promise<Account | null> {
	const account = await getAccountByDiscordId(interaction.user.id).catch(
		() => null,
	);
	const denial = botAdminDenial(account);
	if (denial) {
		await interaction.reply({
			content: languageText(BOT_ADMIN_DENIAL_LABEL[denial], language),
			ephemeral: true,
		});
		return null;
	}
	return account;
}
