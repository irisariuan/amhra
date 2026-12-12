import { Memo } from "../memo";
import { prisma } from "../db/core";
import { createWebAccount } from "../db/account";
import { requireSecret } from "../secrets";
import { readSetting } from "../setting";
import type { Account } from "@prisma/client";

const setting = readSetting();
/**
 * Each linked account's Discord servers, for three minutes.
 *
 * Every dashboard poll checks this (every two seconds per open tab), so it is
 * keyed by account: a hit then needs neither the database nor Discord. Tabs
 * that ask at the same moment share one request, which matters because Discord
 * rate-limits this endpoint hard. A failed read is not kept.
 */
const userGuildCache = new Memo<string, Guild[] | null>(
	1000 * 60 * 3,
	1000,
	(guilds) => guilds === null,
);

export interface Guild {
	id: string;
	name: string;
}

interface DiscordOAuthData {
	access_token: string;
	token_type: string;
	refresh_token: string;
	expires_in: number;
}

async function exchangeCode(code: string): Promise<DiscordOAuthData | null> {
	try {
		const res = await fetch("https://discord.com/api/oauth2/token", {
			method: "POST",
			body: new URLSearchParams({
				client_id: setting.CLIENT_ID,
				client_secret: requireSecret("OAUTH_TOKEN"),
				code,
				grant_type: "authorization_code",
				redirect_uri: setting.REDIRECT_URI,
			}).toString(),
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
		});
		if (!res.ok) return null;
		return await res.json();
	} catch {
		return null;
	}
}

async function fetchDiscordUser(
	oauth: DiscordOAuthData,
): Promise<{ id: string; username?: string; bot?: boolean } | null> {
	const res = await fetch("https://discord.com/api/users/@me", {
		headers: { Authorization: `${oauth.token_type} ${oauth.access_token}` },
	});
	if (!res.ok) return null;
	return res.json();
}

/**
 * Completes a Discord OAuth code exchange and resolves it to an account.
 * If the Discord identity is already linked, that account is returned; if
 * `linkTo` is provided (an authenticated web account), the identity is attached
 * to it; otherwise a fresh web account is created and linked. Returns null on
 * any failure or if a bot account is presented.
 */
export async function resolveDiscordLogin(
	code: string,
	linkTo?: string,
): Promise<Account | null> {
	const oauth = await exchangeCode(code);
	if (!oauth) return null;
	const discordUser = await fetchDiscordUser(oauth);
	if (!discordUser || discordUser.bot || !discordUser.id) return null;

	const existing = await prisma.discordIdentity.findUnique({
		where: { discordId: discordUser.id },
		include: { account: true },
	});

	const identityData = {
		username: discordUser.username,
		token: oauth.access_token,
		tokenType: oauth.token_type,
		refreshToken: oauth.refresh_token,
		accessTokenExpiresAt: BigInt(Date.now() + oauth.expires_in * 1000),
	};

	// Already linked: refresh stored tokens and log into that account.
	if (existing) {
		// Linking must not hand the signed-in user a session for another account.
		if (linkTo && existing.account.id !== linkTo) return null;
		await prisma.discordIdentity.update({
			where: { discordId: discordUser.id },
			data: identityData,
		});
		// Logging in again is how someone shows they joined a new server
		userGuildCache.delete(existing.account.id);
		return existing.account;
	}

	const accountId = linkTo ?? (await createWebAccount(discordUser.username)).id;
	// An account holds one Discord identity. Linking a different Discord user
	// to an account that already has one replaces it, rather than failing on
	// the unique account id.
	await prisma.$transaction([
		prisma.discordIdentity.deleteMany({ where: { accountId } }),
		prisma.discordIdentity.create({
			data: { discordId: discordUser.id, accountId, ...identityData },
		}),
	]);
	userGuildCache.delete(accountId);
	return prisma.account.findUnique({ where: { id: accountId } });
}

/** The Discord user id linked to this account, or null if none is. */
export async function getLinkedDiscordId(accountId: string): Promise<string | null> {
	const identity = await prisma.discordIdentity.findUnique({
		where: { accountId },
		select: { discordId: true },
	});
	return identity?.discordId ?? null;
}

export async function unlinkDiscord(accountId: string): Promise<void> {
	await prisma.discordIdentity
		.delete({ where: { accountId } })
		.catch(() => {});
	userGuildCache.delete(accountId);
}

/**
 * The account a Discord user is linked to, or null if they never linked one.
 *
 * Linking is what makes a Discord identity usable for anything privileged: the
 * permission bits live on the account, not on the Discord user, so a command
 * that wants an admin has to come through here rather than trust a user ID.
 */
export async function getAccountByDiscordId(
	discordId: string,
): Promise<Account | null> {
	const identity = await prisma.discordIdentity.findUnique({
		where: { discordId },
		include: { account: true },
	});
	return identity?.account ?? null;
}

async function refreshDiscordToken(
	discordId: string,
): Promise<string | null> {
	const identity = await prisma.discordIdentity.findUnique({
		where: { discordId },
	});
	if (!identity) return null;
	const res = await fetch("https://discord.com/api/oauth2/token", {
		method: "POST",
		body: new URLSearchParams({
			client_id: setting.CLIENT_ID,
			client_secret: requireSecret("OAUTH_TOKEN"),
			refresh_token: identity.refreshToken,
			grant_type: "refresh_token",
		}).toString(),
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		signal: AbortSignal.timeout(10_000),
	});
	if (!res.ok) return null;
	const oauth: DiscordOAuthData = await res.json();
	await prisma.discordIdentity.update({
		where: { discordId },
		data: {
			token: oauth.access_token,
			tokenType: oauth.token_type,
			refreshToken: oauth.refresh_token,
			accessTokenExpiresAt: BigInt(Date.now() + oauth.expires_in * 1000),
		},
	});
	return oauth.access_token;
}

/** The Discord guilds the linked user belongs to (cached briefly). */
export function getLinkedUserGuilds(
	accountId: string,
): Promise<Guild[] | null> {
	return userGuildCache.get(accountId, () => fetchLinkedUserGuilds(accountId));
}

async function fetchLinkedUserGuilds(
	accountId: string,
): Promise<Guild[] | null> {
	const identity = await prisma.discordIdentity.findUnique({
		where: { accountId },
	});
	if (!identity) return null;

	let token = identity.token;
	let res = await fetch("https://discord.com/api/users/@me/guilds", {
		headers: { Authorization: `${identity.tokenType} ${token}` },
		signal: AbortSignal.timeout(10_000),
	});
	if (!res.ok) {
		const refreshed = await refreshDiscordToken(identity.discordId);
		if (!refreshed) return null;
		token = refreshed;
		res = await fetch("https://discord.com/api/users/@me/guilds", {
			headers: { Authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(10_000),
		});
		if (!res.ok) return null;
	}
	return ((await res.json()) as Guild[] | null) ?? [];
}

export async function getAllPlayingGuilds() {
	// Loaded here rather than at the top of the file. `lib/client` builds its
	// command map while it is being imported, and that map loads every command
	// module — one of which reaches this file. Importing the client up here
	// closes that circle: whichever of the two is loaded first sees the other
	// half-built, and the command that started it has no `default` yet.
	const { client } = await import("../client.js");
	return Promise.all(
		Array.from(client.player.keys()).map(async v => ({
			id: v,
			// A guild the bot was removed from while its player was still
			// around would otherwise throw, and fail the whole list
			name: (await client.guilds.fetch(v).catch(() => null))?.name ?? null,
		})),
	);
}

/** Playing guilds visible to a Discord-linked account (intersection). */
export async function getPlayingGuildsForAccount(
	accountId: string,
): Promise<{ id: string; name: string | null }[]> {
	const playing = await getAllPlayingGuilds();
	const userGuilds = await getLinkedUserGuilds(accountId);
	if (!userGuilds) return [];
	const ids = new Set(userGuilds.map(g => g.id));
	return playing.filter(g => ids.has(g.id));
}
