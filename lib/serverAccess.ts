import type { Account } from "@prisma/client";
import { PermissionFlagsBits, type GuildMember } from "discord.js";
import { getLinkedDiscordId } from "./auth/discord";
import type { CustomClient } from "./custom";
import { hasPermission, Permission } from "./db/account";
import { guildSetting } from "./guildSetting";
import { flagsFor, NO_FLAGS, type ServerActor } from "./serverSettingPlan";

/**
 * Who a member is to their server's settings: an admin if Discord says they
 * are an Administrator (the owner always is), and whatever flags their roles
 * were given besides. Never a web admin: that is on the dashboard account.
 * lib/moderation.ts keeps a copy, to stay off the database: change both.
 */
export function memberActor(member: GuildMember): ServerActor {
	return {
		webAdmin: false,
		admin: member.permissions.has(PermissionFlagsBits.Administrator),
		flags: flagsFor(member.roles.cache.keys(), guildSetting(member.guild.id).roles),
	};
}

/**
 * Who a dashboard account is to a server's settings.
 *
 * A web admin with the Servers flag is one for every server, joined or not.
 * Anyone else is looked up as a member through their linked Discord account,
 * which only works where the bot is: a server it has not joined has no member
 * list to ask.
 */
export async function accountActor(
	client: CustomClient,
	account: Account,
	guildId: string,
): Promise<ServerActor> {
	if (account.type === "web" && hasPermission(account, Permission.Servers)) {
		return { webAdmin: true, admin: false, flags: NO_FLAGS };
	}
	const nobody: ServerActor = { webAdmin: false, admin: false, flags: NO_FLAGS };
	if (account.type !== "web") return nobody;
	const discordId = await getLinkedDiscordId(account.id);
	if (!discordId) return nobody;
	const guild = client.guilds.cache.get(guildId);
	if (!guild) return nobody;
	const member = await guild.members.fetch(discordId).catch(() => null);
	return member ? memberActor(member) : nobody;
}

/**
 * The Discord member behind a dashboard account in a server, through its
 * linked Discord account; null when there is none, or the bot is not there.
 */
export async function accountMember(
	client: CustomClient,
	account: Account,
	guildId: string,
): Promise<GuildMember | null> {
	if (account.type !== "web") return null;
	const discordId = await getLinkedDiscordId(account.id).catch(() => null);
	const guild = discordId ? client.guilds.cache.get(guildId) : undefined;
	if (!discordId || !guild) return null;
	return guild.members.cache.get(discordId) ?? (await guild.members.fetch(discordId).catch(() => null));
}

/** The promise's value, or null once `ms` has passed without one. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), ms);
	});
	return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
