import type { Account } from "@prisma/client";
import { type GuildMember, RESTJSONErrorCodes } from "discord.js";
import type { NextFunction, Request, Response } from "express";
import { getLinkedDiscordId, getLinkedUserGuilds } from "../auth/discord";
import type { CustomClient } from "../custom";
import { linkOwner } from "../dashboardLinkOwner";
import { hasPermission, Permission } from "../db/account";
import { runningFleet } from "../fleet/fleet";
import { helperPlayers } from "../fleet/players";
import { logger } from "../log/logger";
import { memberBlockFor } from "../memberBlock";
import { Memo } from "../memo";
import { memberActor } from "../serverAccess";
import { opensAnyPlayer } from "../serverSettingPlan";
import { connectionByKey, guildOfKey, helperKey, helperOfKey, keyOf } from "../voice/native";
import { botIn, takesBot } from "../voice/bringBot";
import { accountCanAccessGuild, getRequestAccount } from "./auth";
import { dashboardMember } from "./moderationRoutes";
import { mayOpen, parsePlayerId, type PlayerAccess, playerId, type PlayerRef } from "./playerPlan";

const log = logger("dashboard");

/**
 * Which players a dashboard account may open: the one in the voice channel
 * they are in, and the others with the right to (playerPlan.ts). The player
 * page and the Tracks page both show whichever is open.
 */

/** The Discord user behind an account: linked to it, or whom a /dashboard link was made for. */
export async function discordIdOf(account: Account): Promise<string | null> {
	return account.type === "web" ? getLinkedDiscordId(account.id) : linkOwner(account.id);
}

/** The voice channel a player's bot is in. */
export function playerChannel(client: CustomClient, { guildId, helperId }: PlayerRef): string | null {
	if (helperId) return connectionByKey(helperKey(guildId, helperId))?.channelId ?? null;
	return client.guilds.cache.get(guildId)?.members.me?.voice.channelId ?? null;
}

function voiceChannelIn(client: CustomClient, guildId: string, discordId: string | null): string | null {
	if (!discordId) return null;
	return client.guilds.cache.get(guildId)?.voiceStates.cache.get(discordId)?.channelId ?? null;
}

/**
 * Members as Discord has them now, for a minute. The bot's own copy is not
 * enough: Discord does not tell it of a role taken away or a member who left.
 */
const freshMembers = new Memo<string, GuildMember | null>(60_000, 1000);

/** Someone as a member of a server, null when they are not one. Throws when Discord can't say. */
export function memberNow(client: CustomClient, guildId: string, discordId: string) {
	return freshMembers.get(`${guildId}/${discordId}`, async () => {
		const guild = client.guilds.cache.get(guildId);
		if (!guild) return null;
		try {
			return await guild.members.fetch({ user: discordId, force: true });
		} catch (error) {
			const { code } = error as { code?: unknown };
			if (code === RESTJSONErrorCodes.UnknownMember || code === RESTJSONErrorCodes.UnknownUser) return null;
			throw error;
		}
	});
}

/** What a Discord user, known to be let into the server's players, may open there. */
export async function accessOf(
	client: CustomClient,
	account: Account,
	discordId: string | null,
	guildId: string,
): Promise<PlayerAccess> {
	const channelId = voiceChannelIn(client, guildId, discordId);
	if (hasPermission(account, Permission.Admin)) return { any: true, channelId };
	if (!discordId) return { any: false, channelId: null, main: account.type === "anonymous" };
	const member = await memberNow(client, guildId, discordId);
	return { any: !!member && opensAnyPlayer(memberActor(member)), channelId };
}

export async function canOpenPlayer(client: CustomClient, account: Account, ref: PlayerRef): Promise<boolean> {
	if (hasPermission(account, Permission.Admin)) return true;
	if (!(await accountCanAccessGuild(client, account, ref.guildId))) return false;
	const discordId = await discordIdOf(account);
	const at = playerChannel(client, ref);
	// Their own channel's needs no word from Discord
	if (mayOpen({ any: false, channelId: voiceChannelIn(client, ref.guildId, discordId) }, ref, at)) return true;
	return mayOpen(await accessOf(client, account, discordId, ref.guildId), ref, at);
}

/** A player as the dashboard lists it. */
export interface PlayerView {
	/** What the dashboard asks for it by (playerPlan.ts) */
	id: string;
	guildId: string;
	guildName: string | null;
	channelId: string | null;
	channelName: string | null;
	/** The helper bot playing; null for the main bot */
	helperId: string | null;
	botName: string | null;
	/** It is in the voice channel they are in */
	mine: boolean;
	nowPlaying: string | null;
}

/** Which servers an account is let into at all: every one, or those they are in or were linked to. Throws when Discord can't say. */
export async function reachOf(account: Account, discordId: string | null): Promise<(guildId: string) => boolean> {
	if (hasPermission(account, Permission.Admin)) return () => true;
	if (account.type === "anonymous") return (guildId) => account.guildScope.includes(guildId);
	const guilds = discordId ? await getLinkedUserGuilds(account.id) : [];
	if (!guilds) throw new Error("Discord did not say which servers they are in");
	const allowed = new Set(guilds.map((guild) => guild.id));
	return (guildId) => allowed.has(guildId);
}

/** Every player an account may open, theirs first, and the voice channel they are in. Throws when Discord can't say. */
export async function playersFor(client: CustomClient, account: Account) {
	const discordId = await discordIdOf(account);
	const reach = await reachOf(account, discordId);

	const bots = new Map((runningFleet()?.status() ?? []).map((bot) => [bot.id, bot]));
	const refs: PlayerRef[] = [
		// A helper in someone's channel answers them before the main bot does, as for commands
		...[...helperPlayers.keys()].map((key) => ({ guildId: guildOfKey(key), helperId: helperOfKey(key) ?? undefined })),
		...[...client.player.keys()].map((guildId) => ({ guildId })),
	].filter((ref) => reach(ref.guildId));

	const access = new Map<string, PlayerAccess>();
	await Promise.all(
		[...new Set(refs.map((ref) => ref.guildId))].map(async (guildId) => {
			access.set(guildId, await accessOf(client, account, discordId, guildId));
		}),
	);

	const content = refs.flatMap((ref): PlayerView[] => {
		const channelId = playerChannel(client, ref);
		const held = access.get(ref.guildId) ?? null;
		if (!mayOpen(held, ref, channelId)) return [];
		const guild = client.guilds.cache.get(ref.guildId);
		const player = ref.helperId ? helperPlayers.get(keyOf(ref)) : client.player.get(ref.guildId);
		return [
			{
				id: playerId(ref),
				guildId: ref.guildId,
				guildName: guild?.name ?? null,
				channelId,
				channelName: (channelId && guild?.channels.cache.get(channelId)?.name) || null,
				helperId: ref.helperId ?? null,
				botName: (ref.helperId ? bots.get(ref.helperId)?.username : client.user?.username) ?? null,
				mine: channelId !== null && channelId === held?.channelId,
				nowPlaying: player?.isPlaying ? (player.nowPlaying?.title ?? null) : null,
			},
		];
	});
	content.sort(
		(a, b) =>
			Number(b.mine) - Number(a.mine) ||
			(a.guildName ?? "").localeCompare(b.guildName ?? "") ||
			(a.channelName ?? "").localeCompare(b.channelName ?? ""),
	);

	// Where they are, for the page to say when no bot is there
	const seat = discordId
		? [...client.guilds.cache.values()]
				.filter((guild) => reach(guild.id))
				.map((guild) => ({ guild, channelId: voiceChannelIn(client, guild.id, discordId) }))
				.find((at) => at.channelId)
		: undefined;
	const seatChannel = seat?.guild.channels.cache.get(seat.channelId!);
	return {
		content,
		/** Whose voice channel to look for is known */
		linked: !!discordId,
		voice: seat
			? {
					guildName: seat.guild.name,
					channelName: seatChannel?.name ?? null,
					guildId: seat.guild.id,
					channelId: seat.channelId!,
					/** A bot can be sent there from the page (joinRoutes.ts) */
					canJoin:
						!!seatChannel &&
						takesBot(seatChannel) &&
						!botIn(seat.guild.id, seatChannel.id) &&
						(hasPermission(account, Permission.Admin) || !memberBlockFor(seat.guild.id, discordId!)) &&
						!(await dashboardMember(client, account, seat.guild.id)).off("join"),
				}
			: null,
	};
}

/**
 * Lets a request through to the player it names, in the path's `:playerId` or
 * the body's `guildId` and `helperId`, and leaves which one on `res.locals`.
 */
export function checkPlayerMiddleware(client: CustomClient) {
	return async (req: Request, res: Response, next: NextFunction) => {
		const account = getRequestAccount(res);
		if (!account) return res.sendStatus(401);
		const ref =
			req.params.playerId !== undefined
				? parsePlayerId(req.params.playerId)
				: parsePlayerId(req.body?.helperId === undefined ? req.body?.guildId : `${req.body.guildId}.${req.body.helperId}`);
		if (!ref) return res.sendStatus(400);
		// In a body the helper is named apart, so what is stored under `guildId` is a server's id
		if (req.params.playerId === undefined && ref.guildId !== req.body.guildId) return res.sendStatus(400);
		try {
			if (await canOpenPlayer(client, account, ref)) {
				res.locals.player = ref;
				return next();
			}
			log.debug(`${req.method} ${req.path} refused: account ${account.id} may not open that player`, { guild: ref.guildId });
			return res.status(403).json({ error: "other-channel" });
		} catch (err) {
			log.error("Could not check who may open a player", { error: err });
			return res.sendStatus(500);
		}
	};
}

/** The player {@link checkPlayerMiddleware} let the request through to. */
export function requestedPlayer(res: Response): PlayerRef {
	return res.locals.player as PlayerRef;
}
