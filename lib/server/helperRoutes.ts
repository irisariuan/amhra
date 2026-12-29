import { PermissionFlagsBits } from "discord.js";
import type { Express } from "express";
import bodyParser from "body-parser";
import { z } from "zod";
import type { CustomAudioPlayer, CustomClient } from "../custom";
import { Permission } from "../db/account";
import { fleetBin, helperInvite, runningFleet } from "../fleet/fleet";
import {
	addHelper,
	hasHelperFor,
	listHelpers,
	looksLikeBotToken,
	MissingHelperKey,
	removeHelper,
	setHelperEnabled,
	tokenUserId,
} from "../fleet/helpers";
import { refreshHelpers } from "../fleet/manager";
import { helperPlayers } from "../fleet/players";
import { logger } from "../log/logger";
import { hasSecret } from "../secrets";
import { helperConnections, helperKey, voiceProblem } from "../voice/native";
import { auth, getRequestAccount } from "./auth";
import { forgetHelperPresence } from "./botProfileRoutes";
import { playerId, type PlayerRef } from "./playerPlan";

const log = logger("dashboard");

/**
 * The helper bots, for the dashboard's admin Overview: who they are, whether
 * they are logged in, where each is playing, and adding or removing one.
 * Admins only. A token goes in once and never comes back out.
 */

const AddSchema = z.object({
	token: z.string().min(1).max(200),
	label: z.string().max(60).optional(),
});
const EnableSchema = z.object({ enabled: z.boolean() });

/** One helper as the dashboard shows it. */
export interface HelperView {
	id: string;
	label: string | null;
	enabled: boolean;
	state: "connecting" | "online" | "failed" | "offline";
	error: string | null;
	userId: string | null;
	username: string | null;
	avatarUrl: string | null;
	inviteUrl: string | null;
	serverCount: number;
	seats: {
		guildId: string;
		guildName: string | null;
		channelId: string;
		channelName: string | null;
		ready: boolean;
		nowPlaying: string | null;
		nowPlayingUrl: string | null;
	}[];
}

/** A helper's picture on Discord; null without one, or while it is not signed in. */
function avatarUrl(bot: { userId: string | null; avatar: string | null } | undefined) {
	return bot?.userId && bot.avatar
		? `https://cdn.discordapp.com/avatars/${bot.userId}/${bot.avatar}.png?size=64`
		: null;
}

export function collectHelpers(client: CustomClient) {
	return async () => {
		const records = await listHelpers();
		const status = new Map((runningFleet()?.status() ?? []).map((bot) => [bot.id, bot]));
		const connected = new Map(helperConnections().map((connection) => [connection.key, connection]));
		const helpers: HelperView[] = records.map((record) => {
			const bot = status.get(record.id);
			const userId = bot?.userId ?? null;
			return {
				id: record.id,
				label: record.label,
				enabled: record.enabled,
				state: bot?.state ?? "offline",
				error: bot?.error ?? null,
				userId,
				username: bot?.username ?? null,
				avatarUrl: avatarUrl(bot),
				inviteUrl: userId ? helperInvite(userId) : null,
				serverCount: bot?.guildIds.length ?? 0,
				seats: (bot?.seats ?? []).map((seat) => {
					const guild = client.guilds.cache.get(seat.guildId);
					const key = helperKey(seat.guildId, record.id);
					const player = connected.has(key) ? helperPlayers.get(key) : undefined;
					return {
						guildId: seat.guildId,
						guildName: guild?.name ?? null,
						channelId: seat.channelId,
						channelName: guild?.channels.cache.get(seat.channelId)?.name ?? null,
						ready: seat.ready,
						nowPlaying: player?.nowPlaying?.title ?? null,
						nowPlayingUrl: player?.nowPlaying?.url ?? null,
					};
				}),
			};
		});
		return {
			// What stops helpers from working at all, for the panel to say.
			keySet: hasSecret("HELPER_TOKEN_KEY"),
			rustVoice: voiceProblem() !== "missing",
			fleetBuilt: fleetBin.available(),
			running: runningFleet()?.running ?? false,
			helpers,
		};
	};
}

export function registerHelperRoutes(app: Express, client: CustomClient) {
	const jsonParser = bodyParser.json();
	const collect = collectHelpers(client);

	app.get("/api/admin/helpers", auth(Permission.Operate, false), async (_req, res) => {
		try {
			return res.json(await collect());
		} catch (error) {
			log.error("Failed to list helpers", { error });
			return res.sendStatus(500);
		}
	});

	app.post("/api/admin/helpers", jsonParser, auth(Permission.Operate, false), async (req, res) => {
		const parsed = AddSchema.safeParse(req.body);
		if (!parsed.success) return res.status(400).json({ error: "bad-request" });
		const token = parsed.data.token.trim();
		if (!looksLikeBotToken(token)) return res.status(400).json({ error: "not-a-bot-token" });
		const userId = tokenUserId(token);
		if (userId && userId === client.user?.id) return res.status(400).json({ error: "main-bot" });
		try {
			if (userId && (await hasHelperFor(userId))) return res.status(409).json({ error: "already-added" });
			const helper = await addHelper(token, parsed.data.label?.trim() || null);
			const account = getRequestAccount(res);
			log.info(`Helper bot ${helper.id} added from the dashboard by account ${account?.id}`);
			await refreshHelpers();
			return res.status(201).json({ id: helper.id });
		} catch (error) {
			if (error instanceof MissingHelperKey) return res.status(409).json({ error: "no-key" });
			log.error("Failed to add a helper", { error });
			return res.sendStatus(500);
		}
	});

	app.post("/api/admin/helpers/:id", jsonParser, auth(Permission.Operate, false), async (req, res) => {
		const parsed = EnableSchema.safeParse(req.body);
		if (!parsed.success) return res.status(400).json({ error: "bad-request" });
		try {
			if (!(await setHelperEnabled(String(req.params.id), parsed.data.enabled))) return res.sendStatus(404);
			await refreshHelpers();
			return res.sendStatus(200);
		} catch (error) {
			log.error("Failed to change a helper", { error });
			return res.sendStatus(500);
		}
	});

	app.delete("/api/admin/helpers/:id", auth(Permission.Operate, false), async (req, res) => {
		try {
			if (!(await removeHelper(String(req.params.id)))) return res.sendStatus(404);
			forgetHelperPresence(String(req.params.id));
			const account = getRequestAccount(res);
			log.info(`Helper bot ${req.params.id} removed from the dashboard by account ${account?.id}`);
			await refreshHelpers();
			return res.sendStatus(200);
		} catch (error) {
			log.error("Failed to remove a helper", { error });
			return res.sendStatus(500);
		}
	});
}

/**
 * The other bots in voice in a player's server, for its page: which bot, which
 * channel, and what it is playing. The main bot's page is told of the helpers;
 * a helper's of the main bot too. Everyone who may open the player is told, so
 * bots in channels that not everyone in the server can see are left out.
 */
export function botsBeside(client: CustomClient, { guildId, helperId }: PlayerRef) {
	const status = new Map((runningFleet()?.status() ?? []).map((bot) => [bot.id, bot]));
	const guild = client.guilds.cache.get(guildId);
	const beside = (id: string | undefined, name: string | null, picture: string | null, channelId: string, player?: CustomAudioPlayer) => ({
		playerId: playerId({ guildId, helperId: id }),
		botId: id ?? client.user?.id ?? "",
		name,
		avatarUrl: picture,
		channelId,
		channelName: guild?.channels.cache.get(channelId)?.name ?? null,
		nowPlaying: player?.nowPlaying?.title ?? null,
		nowPlayingUrl: player?.nowPlaying?.url ?? null,
		queueLength: player?.queue.length ?? 0,
	});
	// The main bot is beside only a helper
	const main = helperId ? client.player.get(guildId) : undefined;
	const mainChannel = guild?.members.me?.voice.channelId;
	const seen = (channelId: string) =>
		!!guild?.channels.cache.get(channelId)?.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel);
	return [
		...(main && mainChannel && seen(mainChannel)
			? [
					beside(
						undefined,
						client.user?.username ?? null,
						client.user?.displayAvatarURL({ size: 64, extension: "png", forceStatic: true }) ?? null,
						mainChannel,
						main,
					),
				]
			: []),
		...helperConnections()
			.filter(({ guildId: id, helper }) => id === guildId && helper && helper.botId !== helperId)
			.filter(({ channelId }) => seen(channelId))
			.map(({ helper, channelId, key }) => {
				const botId = helper?.botId ?? "";
				const bot = status.get(botId);
				return beside(botId, bot?.username ?? null, avatarUrl(bot), channelId, helperPlayers.get(key));
			}),
	];
}
