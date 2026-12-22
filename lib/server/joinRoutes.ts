import { entersState, VoiceConnectionStatus } from "@discordjs/voice";
import type { Account } from "@prisma/client";
import bodyParser from "body-parser";
import { type Guild, PermissionFlagsBits, type VoiceChannel } from "discord.js";
import type { Express } from "express";
import { z } from "zod";
import type { CustomClient } from "../custom";
import { hasPermission, Permission } from "../db/account";
import { logger } from "../log/logger";
import { withTimeout } from "../serverAccess";
import { claimHelper } from "../voice/alwaysOn";
import { botIn, bringBot, takesBot } from "../voice/bringBot";
import type { VoiceHandle } from "../voice/core";
import { guildLanguage } from "../voice/voiceCommands";
import { accountCanAccessGuild, auth, getRequestAccount } from "./auth";
import { dashboardMember } from "./moderationRoutes";
import { accessOf, discordIdOf, memberNow, reachOf } from "./playerAccess";
import { mayBring, type PlayerAccess, playerId } from "./playerPlan";

const log = logger("dashboard");

/**
 * Bringing a bot into voice from the dashboard: to the channel someone is in,
 * and to others with the right to open every player (playerPlan.ts mayBring).
 */

/** How long a bot may take to get in before the page is told it did not. */
const JOIN_WAIT_MS = 15_000;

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
	/** They are in it */
	mine: boolean;
	/** People in it, bots left out */
	people: number;
}

/** The channels without a bot that an account may send one to, theirs first. Throws when Discord can't say. */
export async function joinableFor(client: CustomClient, account: Account): Promise<JoinableChannel[]> {
	const discordId = await discordIdOf(account);
	const reach = await reachOf(account, discordId);
	const lists = await Promise.all(
		[...client.guilds.cache.values()]
			.filter((guild) => reach(guild.id))
			.map(async (guild) => channelsIn(guild, await accessOf(client, account, discordId, guild.id), await entry(client, account, discordId, guild.id))),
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
		.sort((a, b) => a.position - b.position)
		.map((channel) => ({
			guildId: guild.id,
			guildName: guild.name,
			channelId: channel.id,
			channelName: channel.name,
			mine: channel.id === access.channelId,
			people: channel.members.filter((member) => !member.user.bot).size,
		}));
}

const JoinSchema = z.object({ guildId: z.string().regex(/^\d{15,21}$/), channelId: z.string().regex(/^\d{15,21}$/) });

export type JoinError = "other-channel" | "blocked" | "no-channel" | "no-access" | "busy" | "failed";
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
	const access = await accessOf(client, account, discordId, guildId);
	const mayEnter = await entry(client, account, discordId, guildId);
	if (!channel?.isVoiceBased()) return access.any ? { status: 404, error: "no-channel" } : other;
	if (!mayBring(access, channelId, mayEnter(channel as VoiceChannel))) return other;
	const who = await dashboardMember(client, account, guildId);
	if (who.blocked) return { status: 403, error: "blocked" };

	const there = botIn(guildId, channelId);
	if (!there && !takesBot(channel)) return { status: 409, error: "no-access" };
	// It is theirs now, and not lent to another channel
	if (there) claimHelper(guildId, channelId);
	const brought = there
		? { connection: there }
		: await bringBot(client, channel, { language: guildLanguage(channel.guild), textChannel: channel });
	if ("refused" in brought) return { status: 409, error: "busy" };
	const { connection } = brought;
	if (!(await seated(connection))) return { status: 502, error: "failed" };
	const name = who.author.by ?? `account ${who.author.account ?? account.id}`;
	if (!there) log.info(`${name} sent a bot to channel ${channelId} from the dashboard`, { guild: guildId });
	const helperId = "helper" in connection ? connection.helper?.botId : undefined;
	return { id: playerId({ guildId, helperId }) };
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
