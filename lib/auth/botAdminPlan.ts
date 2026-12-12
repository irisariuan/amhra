import { Permission, hasPermission } from "../permission";

/** Why a Discord user may not run an operator-only command, if they may not. */
export type BotAdminDenial = "not_linked" | "not_admin";

/**
 * Decides whether the account linked to a Discord user may run a command that
 * reaches past one server — restarting the bot, or resetting every guild's
 * player at once.
 *
 * Only the account's own Admin bit counts. Discord server roles do not: owning
 * or administering a server makes someone an operator of that server, not of
 * this bot, and these commands affect everyone else's servers too. So a
 * Discord user with no linked account is turned away, however much power they
 * have in the server they typed the command in.
 */
export function botAdminDenial(
	account: { permission: number } | null,
): BotAdminDenial | null {
	if (!account) return "not_linked";
	if (!hasPermission(account, Permission.Admin)) return "not_admin";
	return null;
}

/** The message label to answer each denial with. */
export const BOT_ADMIN_DENIAL_LABEL: Record<BotAdminDenial, string> = {
	not_linked: "bot_admin_not_linked",
	not_admin: "bot_admin_only",
};
