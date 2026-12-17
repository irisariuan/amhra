import type { Account } from "@prisma/client";
import { PermissionFlagsBits, type GuildMember } from "discord.js";
import { getAccountByDiscordId, getLinkedDiscordId } from "./auth/discord";
import type { CustomClient } from "./custom";
import { hasPermission, Permission } from "./db/account";
import { GLOBAL_SERVER_ID, guildSetting } from "./guildSetting";
import { globalApp } from "./misc";
import {
	flagsFor,
	holdsChunk,
	isLocked,
	NO_FLAGS,
	SERVER_SETTINGS,
	type ServerActor,
	type ServerSettingKey,
} from "./serverSettingPlan";

/**
 * Who a member is to their server's settings: an admin if Discord says they
 * are an Administrator (the owner always is), and whatever flags their roles
 * were given besides. Not yet a web admin: see {@link discordActor}.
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
 * How long a Discord command waits for the database before it treats the
 * member as not a web admin: the reply must come within Discord's 3 s.
 */
export const ACCOUNT_LOOKUP_MS = 1500;

/** The promise's value, or null once `ms` has passed without one. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), ms);
	});
	return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * {@link memberActor}, and a web admin too if the member linked a dashboard
 * account that is one. The flag lives on the account, never on the Discord
 * user, so it is looked up rather than trusted; with the database away they
 * are simply not one.
 */
export async function discordActor(member: GuildMember): Promise<ServerActor> {
	const lookup = await withTimeout(
		getAccountByDiscordId(member.id).then(
			(account) => ({ account }),
			() => ({ account: null }),
		),
		ACCOUNT_LOOKUP_MS,
	);
	// A slow database refuses a real web admin: say so, so it can be seen
	if (!lookup) {
		globalApp.warn(
			`Account lookup for ${member.id} took over ${ACCOUNT_LOOKUP_MS} ms; not treated as a web admin`,
		);
	}
	const account = lookup?.account;
	return {
		...memberActor(member),
		webAdmin: !!account && hasPermission(account, Permission.Servers),
	};
}

/**
 * Why a member may not change one of their server's settings from Discord:
 * "forbidden" without the chunk, "locked" when a web admin locked it, or
 * null when they may.
 */
export async function refusal(
	member: GuildMember,
	key: ServerSettingKey,
): Promise<"forbidden" | "locked" | null> {
	const actor = await discordActor(member);
	if (actor.webAdmin) return null;
	if (!holdsChunk(actor, SERVER_SETTINGS[key].chunk)) return "forbidden";
	const locked = isLocked(key, guildSetting(GLOBAL_SERVER_ID), guildSetting(member.guild.id));
	return locked ? "locked" : null;
}
