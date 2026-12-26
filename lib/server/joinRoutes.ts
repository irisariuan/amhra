import { entersState, VoiceConnectionStatus } from "@discordjs/voice";
import type { Account } from "@prisma/client";
import bodyParser from "body-parser";
import { type Guild, PermissionFlagsBits, type VoiceChannel } from "discord.js";
import type { Express } from "express";
import { z } from "zod";
import type { CustomClient } from "../custom";
import { hasPermission, Permission } from "../db/account";
import { JoinRefused } from "../fleet/fleet";
import { logger } from "../log/logger";
import { memberBlockFor } from "../memberBlock";
import { memberNow } from "../memberNow";
import { withTimeout } from "../serverAccess";
import { claimHelper } from "../voice/alwaysOn";
import { botIn, bringBot, mainSeat, takesBot } from "../voice/bringBot";
import { destroyAudioPlayer, disconnectConnection, type VoiceHandle } from "../voice/core";
import { guildLanguage } from "../voice/voiceCommands";
import { accountCanAccessGuild, auth, getRequestAccount } from "./auth";
import { byPlace, categoryOf } from "./channelPlace";
import { dashboardMember } from "./moderationRoutes";
import { accessOf, discordIdOf, reachOf } from "./playerAccess";
import { mayBring, type PlayerAccess, playerId } from "./playerPlan";

const log = logger("dashboard");

/**
 * Bringing a bot into voice from the dashboard: to the channel someone is in,
 * and to others with the right to open every player (playerPlan.ts mayBring).
 * A /dashboard link brings one only to its maker's channel.
 */

/** How long a bot may take to get in before the page is told it did not. */
const JOIN_WAIT_MS = 15_000;

/**
 * Where an account may send a bot. A /dashboard link works for whoever holds
 * it, with no sign-in, so its maker's right to other channels stays out of it.
 */
async function bringAccess(client: CustomClient, account: Account, discordId: string | null, guildId: string): Promise<PlayerAccess> {
	const access = await accessOf(client, account, discordId, guildId);
	return account.type === "anonymous" ? { ...access, any: false } : access;
}

/** Whether an account may enter these channels themselves. Throws when Discord can't say. */
async function entry(client: CustomClient, account: Account, discordId: string | null, guildId: string) {
	if (hasPermission(account, Permission.Admin)) return () => true;
	const member = discordId ? await memberNow(client, guildId, discordId) : null;
	return (channel: VoiceChannel) =>
		!!member &&
		!!channel.permissionsFor(member)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]);
}

export interface JoinableChannel {
	guildId: string;
	guildName: string;
	channelId: string;
	channelName: string;
	/** The category it is under in Discord */
	category: { id: string; name: string } | null;
	/** They are in it */
	mine: boolean;
	/** People in it, bots left out */
	people: number;
}

/** The channels without a bot that an account may send one to, theirs first. A server Discord can't tell about is left out. */
export async function joinableFor(client: CustomClient, account: Account): Promise<JoinableChannel[]> {
	const discordId = await discordIdOf(account);
	const reach = await reachOf(account, discordId);
	const lists = await Promise.all(
		[...client.guilds.cache.values()]
			.filter((guild) => reach(guild.id))
			// Someone blocked from the bot there would only be refused
			.filter((guild) => hasPermission(account, Permission.Admin) || !discordId || !memberBlockFor(guild.id, discordId))
			.map(async (guild) => {
				try {
					// Nor someone /join is turned off for
					if ((await dashboardMember(client, account, guild.id)).off("join")) return [];
					const access = await bringAccess(client, account, discordId, guild.id);
					return channelsIn(guild, access, await entry(client, account, discordId, guild.id));
				} catch (error) {
					log.warn("Could not list the channels someone may send a bot to", { guild: guild.id, error });
					return [];
				}
			}),
	);
	return lists
		.sort((a, b) => (a[0]?.guildName ?? "").localeCompare(b[0]?.guildName ?? ""))
		.flat()
		.sort((a, b) => Number(b.mine) - Number(a.mine));
}

function channelsIn(guild: Guild, access: PlayerAccess, mayEnter: (channel: VoiceChannel) => boolean): JoinableChannel[] {
	if (!access.any && !access.channelId) return [];
	return [...guild.channels.cache.values()]
		.filter((channel) => takesBot(channel))
		.filter((channel) => mayBring(access, channel.id, mayEnter(channel)) && !botIn(guild.id, channel.id))
		// Nobody can be heard in the AFK channel
		.filter((channel) => channel.id !== guild.afkChannelId || channel.id === access.channelId)
		.sort(byPlace)
		.map((channel) => ({
			guildId: guild.id,
			guildName: guild.name,
			channelId: channel.id,
			channelName: channel.name,
			category: categoryOf(channel),
			mine: channel.id === access.channelId,
			people: channel.members.filter((member) => !member.user.bot).size,
		}));
}

const JoinSchema = z.object({ guildId: z.string().regex(/^\d{15,21}$/), channelId: z.string().regex(/^\d{15,21}$/) });

export type JoinError = "other-channel" | "blocked" | "command-off" | "no-channel" | "no-access" | "busy" | "failed";
type JoinResult = { id: string } | { status: number; error: JoinError };

/** Send a bot to a channel for an account; the id of its player once it is in. */
export async function joinFor(
	client: CustomClient,
	account: Account,
	{ guildId, channelId }: { guildId: string; channelId: string },
): Promise<JoinResult> {
	const other = { status: 403, error: "other-channel" } as const;
	if (!(await accountCanAccessGuild(client, account, guildId))) return other;
	const discordId = await discordIdOf(account);
	const channel = client.guilds.cache.get(guildId)?.channels.cache.get(channelId);
	const access = await bringAccess(client, account, discordId, guildId);
	const mayEnter = await entry(client, account, discordId, guildId);
	if (!channel?.isVoiceBased() || !mayBring(access, channelId, mayEnter(channel as VoiceChannel))) {
		// The same for a channel hidden from them as for one that is not there
		return access.any ? { status: 404, error: "no-channel" } : other;
	}
	const who = await dashboardMember(client, account, guildId);
	if (who.blocked) return { status: 403, error: "blocked" };
	if (who.off("join")) return { status: 403, error: "command-off" };

	const there = botIn(guildId, channelId);
	if (!there && !takesBot(channel)) return { status: 409, error: "no-access" };
	// It is theirs now, and not lent to another channel
	if (there) claimHelper(guildId, channelId);
	const hadPlayer = client.player.has(guildId);
	const brought = there
		? { connection: there }
		: await bringBot(client, channel, { language: guildLanguage(channel.guild), textChannel: channel, sparing: true });
	if ("refused" in brought) {
		const noneFree = brought.refused === "busy" || (brought.error instanceof JoinRefused && brought.error.reason === "noFreeBot");
		return noneFree ? { status: 409, error: "busy" } : { status: 502, error: "failed" };
	}
	const { connection } = brought;
	if (!(await seated(connection))) {
		if (!there) undoJoin(client, guildId, connection, hadPlayer);
		return { status: 502, error: "failed" };
	}
	const name = who.author.by ?? `account ${who.author.account ?? account.id}`;
	if (!there) log.info(`${name} sent a bot to channel ${channelId} from the dashboard`, { guild: guildId });
	const helperId = "helper" in connection ? connection.helper?.botId : undefined;
	return { id: playerId({ guildId, helperId }) };
}

/** Clear away the main bot's join that came to nothing, so the next try starts afresh; not one made since. */
function undoJoin(client: CustomClient, guildId: string, connection: VoiceHandle, hadPlayer: boolean) {
	const now = mainSeat(guildId)?.connection;
	if (now && now !== connection) return;
	if (now) disconnectConnection(now);
	if (!hadPlayer) destroyAudioPlayer(client, guildId);
}

/** Whether the bot got into its channel, waiting while it is on its way. */
async function seated(connection: VoiceHandle): Promise<boolean> {
	const joined = "connected" in connection ? connection.connected : entersState(connection, VoiceConnectionStatus.Ready, JOIN_WAIT_MS);
	return !!(await withTimeout(
		joined.then(
			() => true,
			() => false,
		),
		JOIN_WAIT_MS,
	));
}

export function registerJoinRoutes(app: Express, client: CustomClient) {
	app.get("/api/joinable", auth(Permission.User), async (_req, res) => {
		const account = getRequestAccount(res);
		if (!account) return res.sendStatus(401);
		try {
			return res.json({ content: await joinableFor(client, account) });
		} catch (error) {
			log.warn("Could not list the channels someone may send a bot to", { error });
			return res.sendStatus(502);
		}
	});

	app.post("/api/join", bodyParser.json(), auth(Permission.User), async (req, res) => {
		const account = getRequestAccount(res);
		if (!account) return res.sendStatus(401);
		const parsed = JoinSchema.safeParse(req.body);
		if (!parsed.success) return res.sendStatus(400);
		try {
			const result = await joinFor(client, account, parsed.data);
			if ("id" in result) return res.json(result);
			log.debug(`Sending a bot to channel ${parsed.data.channelId} refused (${result.error})`, { guild: parsed.data.guildId });
			return res.status(result.status).json({ error: result.error });
		} catch (error) {
			log.error("Could not send a bot to a channel", { guild: parsed.data.guildId, error });
			return res.status(502).json({ error: "failed" });
		}
	});
}
