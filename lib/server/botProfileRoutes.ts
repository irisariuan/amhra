import type { Express } from "express";
import bodyParser from "body-parser";
import { z } from "zod";
import {
	applyMainPresence,
	botDescription,
	editDescription,
	editHelperProfile,
	helperOverrides,
	presenceSchema,
	ProfileRefused,
	ProfileTimedOut,
	savePresence,
	storedPresence,
	type ProfileChange,
	forgetBotDescription,
	forgetHelperBanner,
	profileRequestSchema,
	resolveFromMain,
	type ProfileRequest,
	helperBanner,
} from "../botProfile";
import type { CustomClient } from "../custom";
import { Permission } from "../db/account";
import { runningFleet } from "../fleet/fleet";
import { helperToken, listHelpers } from "../fleet/helpers";
import { refreshHelpers } from "../fleet/manager";
import { logger } from "../log/logger";
import { auth, getRequestAccount } from "./auth";

const log = logger("dashboard");

/**
 * The dashboard's Bot profile page: how the main bot and each helper show in
 * Discord. Status and activity apply live and are kept across restarts; name,
 * avatar, banner and description go straight to Discord, which keeps them itself.
 * Web admins with the BotProfile flag only.
 */

const PresenceBody = z.object({
	/** "main", "helpers" (every helper), or one helper's id. */
	target: z.string().min(1).max(64),
	/** Null takes the entry back out: online with no activity, or the shared one for a helper. */
	presence: presenceSchema.nullable(),
});

export const ProfileBody = z.object({ target: z.string().min(1).max(64) }).and(profileRequestSchema);

function avatarUrl(userId: string | null, hash: string | null | undefined, size = 128) {
	if (!userId || !hash) return null;
	const ext = hash.startsWith("a_") ? "gif" : "png";
	return `https://cdn.discordapp.com/avatars/${userId}/${hash}.${ext}?size=${size}`;
}

function bannerUrl(userId: string | null, hash: string | null | undefined) {
	if (!userId || !hash) return null;
	const ext = hash.startsWith("a_") ? "gif" : "png";
	return `https://cdn.discordapp.com/banners/${userId}/${hash}.${ext}?size=600`;
}

export function sendRefusal(res: import("express").Response, error: ProfileRefused) {
	// A 5xx from Discord's edge may come after it passed the change on: as a timeout
	if (error.status >= 500) {
		return res.status(504).json({ error: "maybe-applied", message: error.discordMessage, retryAfter: null });
	}
	return res.status(error.status === 429 ? 429 : 400).json({
		error: error.status === 429 ? "rate-limited" : "discord-refused",
		message: error.discordMessage,
		retryAfter: error.retryAfter,
	});
}

/** Answers a profile change that did not work */
function sendFailure(res: import("express").Response, error: unknown) {
	if (error instanceof ProfileRefused) return sendRefusal(res, error);
	if (error instanceof ProfileTimedOut) {
		// Not a plain failure: a retry could use up the username limit
		return res.status(504).json({ error: "maybe-applied", message: error.message, retryAfter: null });
	}
	log.error("Failed to change a bot profile", { error });
	return res.sendStatus(500);
}

export function registerBotProfileRoutes(app: Express, client: CustomClient) {
	const jsonParser = bodyParser.json();
	// Avatars and banners come as data URLs of up to 10 MiB
	const imageParser = bodyParser.json({ limit: "15mb" });

	app.get("/api/admin/botProfile", auth(Permission.BotProfile, false), async (_req, res) => {
		try {
			// Banners are only sent on a fetched user
			const me = client.user ? await client.user.fetch().catch(() => client.user) : null;
			const status = new Map((runningFleet()?.status() ?? []).map((bot) => [bot.id, bot]));
			const overrides = helperOverrides();
			const records = await listHelpers().catch((error) => {
				log.error("Could not list helpers for the bot profile page", { error });
				return [];
			});
			// Only a logged-in helper's banner and description are asked for; the rest show none
			const [mainDescription, ...details] = await Promise.all([
				botDescription("main", client.token),
				...records.map(async (record) => {
					if (status.get(record.id)?.state !== "online") return { banner: null, description: null };
					const token = await helperToken(record.id).catch(() => null);
					const [banner, description] = await Promise.all([
						helperBanner(record.id, token),
						botDescription(record.id, token),
					]);
					return { banner, description };
				}),
			]);
			return res.json({
				main: {
					userId: me?.id ?? null,
					username: me?.username ?? null,
					avatarUrl: avatarUrl(me?.id ?? null, me?.avatar),
					bannerUrl: bannerUrl(me?.id ?? null, me?.banner),
					/** Empty when it has none; null when Discord did not say */
					description: mainDescription,
					presence: storedPresence("main"),
				},
				helpersPresence: storedPresence("helpers"),
				helpers: records.map((record, index) => {
					const bot = status.get(record.id);
					const userId = bot?.userId ?? null;
					return {
						id: record.id,
						label: record.label,
						enabled: record.enabled,
						state: bot?.state ?? "offline",
						userId,
						username: bot?.username ?? null,
						avatarUrl: avatarUrl(userId, bot?.avatar),
						bannerUrl: bannerUrl(userId, details[index]?.banner),
						description: details[index]?.description ?? null,
						/** Its own entry; null means it shows the shared one. */
						presence: overrides[record.id] ?? null,
					};
				}),
			});
		} catch (error) {
			log.error("Failed to read the bot profile", { error });
			return res.sendStatus(500);
		}
	});

	app.post("/api/admin/botProfile/presence", jsonParser, auth(Permission.BotProfile, false), async (req, res) => {
		const parsed = PresenceBody.safeParse(req.body);
		if (!parsed.success) return res.status(400).json({ error: "bad-request", issues: parsed.error.issues });
		const { target, presence } = parsed.data;
		try {
			if (target !== "main" && target !== "helpers") {
				const helpers = await listHelpers();
				if (!helpers.some((helper) => helper.id === target)) return res.sendStatus(404);
			}
			savePresence(target, presence);
			const account = getRequestAccount(res);
			log.info(`Presence of ${target} changed from the dashboard by account ${account?.id}`);
			if (target === "main") applyMainPresence(client);
			// The fleet gets every helper's presence with the helper list
			else await refreshHelpers();
			return res.sendStatus(200);
		} catch (error) {
			log.error("Failed to change a presence", { error });
			return res.sendStatus(500);
		}
	});

	// Login is checked before the body is read, so no one without a session can make it parse 15 MB
	app.post("/api/admin/botProfile/profile", auth(Permission.BotProfile, false), imageParser, async (req, res) => {
		const parsed = ProfileBody.safeParse(req.body);
		if (!parsed.success) return res.status(400).json({ error: "bad-request", issues: parsed.error.issues });
		const account = getRequestAccount(res);
		if (parsed.data.description !== undefined) {
			const { target, description } = parsed.data;
			try {
				const token = target === "main" ? client.token : await helperToken(target);
				if (!token) return target === "main" ? res.status(503).json({ error: "not-logged-in" }) : res.sendStatus(404);
				try {
					await editDescription(token, description);
				} finally {
					// Read it again next time, whether this worked or not
					forgetBotDescription(target);
				}
				log.info(`Description of ${target} changed from the dashboard by account ${account?.id}`);
				return res.sendStatus(200);
			} catch (error) {
				return sendFailure(res, error);
			}
		}
		const { target, ...request } = parsed.data as ProfileRequest & { target: string };
		const fromMain = request.avatar === "main" || request.banner === "main";
		// The main bot cannot copy itself
		if (target === "main" && fromMain) return res.status(400).json({ error: "bad-request" });
		try {
			let change: ProfileChange;
			if (fromMain) {
				if (!client.user) return res.status(503).json({ error: "not-logged-in" });
				// Banners are only sent on a fetched user
				const me = await client.user.fetch().catch(() => client.user!);
				try {
					change = await resolveFromMain(request, {
						userId: me.id,
						avatar: me.avatar ?? null,
						banner: me.banner ?? null,
					});
				} catch (error) {
					log.error("Could not copy the main bot's picture", { error });
					return res.status(502).json({ error: "main-picture-failed" });
				}
			} else change = request as ProfileChange;
			if (target === "main") {
				if (!client.user) return res.status(503).json({ error: "not-logged-in" });
				// Sent directly, as for a helper: discord.js would wait out a 429
				// (minutes for profile edits) instead of saying so.
				await editHelperProfile(client.token ?? "", change);
				await client.user.fetch().catch(() => undefined);
			} else {
				const token = await helperToken(target);
				if (!token) return res.sendStatus(404);
				try {
					await editHelperProfile(token, change);
				} finally {
					// Read the banner again next time, whether this worked or not
					forgetHelperBanner(target);
				}
			}
			log.info(`Profile of ${target} (${Object.keys(change).join(", ")}) changed from the dashboard by account ${account?.id}`);
			return res.sendStatus(200);
		} catch (error) {
			return sendFailure(res, error);
		}
	});
}

/** Forget a removed helper's own presence, and what was read about it. */
export function forgetHelperPresence(id: string) {
	if (storedPresence(id)) savePresence(id, null);
	forgetHelperBanner(id);
	forgetBotDescription(id);
}
