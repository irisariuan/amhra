import bodyParser from "body-parser";
import { keyOf, syncNormalize } from "../voice/native";
import { readFileSync } from "node:fs";
import express, { type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { isMusicLink, readMusicLink, resolveMusicLink } from "../musicLinks";
import {
	getYouTubePlaylist,
	getYouTubeVideoInfo,
	isYouTubePlaylist,
	isYouTubeVideo,
	searchYouTubePart,
} from "../youtube";
import type { CustomClient } from "../custom";
import {
	getLinkedDiscordId,
	resolveDiscordLogin,
	unlinkDiscord,
} from "../auth/discord";
import { Permission, adminFlagsOf, hasPermission } from "../db/account";
import {
	beginAddCredential,
	beginAuthentication,
	beginRegistration,
	finishAuthentication,
	finishRegistration,
} from "../auth/webauthn";
import {
	createSession,
	deleteSession,
} from "../db/session";
import { getSuggestions } from "../voice/suggest";
import { exportUserData, forget, privacyReport, setPrivacy } from "../privacy";
import {
	delayLyrics,
	lyricsDelayMs,
	setLyricsDelayMs,
} from "../lyrics";
import { findQueryLyrics, findTrackLyrics, isSourceOf, sourceOf } from "../lyricsSources";
import { choiceOf, readChoice } from "../lyricsChoice";
import { logger, recentLog } from "../log/logger";
import { logCounts, searchLog } from "../log/search";
import { readSetting, reloadSetting, writeJsonSync } from "../setting";
import { applySettingPatch, changedKeys, unsetKeysFrom } from "../settingPatch";
import { versionLabel } from "../version";
import {
	auth,
	authenticate,
	basicCheckBuilder,
	checkGuildMiddleware,
	authAnyAdmin,
	getRequestAccount,
	parseAuthScheme,
} from "./auth";
import { ActionType, event } from "./event";
import {
	GlobalSettingSchema,
	PrivacyForgetSchema,
	PrivacyUploadSchema,
	MaintenanceScheduleSchema,
	ScheduleAddSchema,
	ScheduleRespondSchema,
	SongEditRequestSchema,
	PersonalSettingUploadSchema,
} from "./schema";
import { handleSongInterruption, heldToDjs, isDragging } from "./songEdit";
import { registerCommandOffRoutes } from "./commandOffRoutes";
import { dashboardMember, registerModerationRoutes } from "./moderationRoutes";
import { Language } from "../interaction";
import { getAccountSetting } from "../db/accountSetting";
import { applyPersonalPatch, fromAccountSetting, type PersonalPatch, personalReport } from "../personalSettings";
import { rememberLyrics, replaceUserSetting, setUserSetting, userSetting } from "../userSetting";
import { pinnedLanguage } from "../voice/voiceSetting";
import { languageText } from "../language";
import { connectionAt, queueAt } from "../voice/core";
import {
	publicSchedules,
	requestSchedule,
	respondToSchedule,
} from "../voice/schedule";
import { LEVEL_PART_MS, LEVEL_STEP_MS, songLevels } from "../voice/songLevels";
import { runningSidecar, syncVoiceTimings } from "../voice/sidecar";
import { exitCleanly, supervised } from "../autoUpgrade";
import { pendingRelease, requestApply, requestRestart } from "../deploy";
import { behindItsFiles, tryHotUpgrade } from "../hotUpgrade";
import { cancelMaintenance, scheduleMaintenance } from "../maintenance";
import { collectStatus } from "./status";
import { registerJoinRoutes } from "./joinRoutes";
import { checkPlayerMiddleware, discordIdOf, hidesFrom, playersFor, requestedPlayer } from "./playerAccess";
import { LogQuerySchema } from "./logQuery";
import { nudgePlayer, playerData, playerDataFor, registerStream, servedEntry } from "./stream";
import { registerPipelineRoutes } from "./pipelineRoutes";
import { registerServerRoutes } from "./serverRoutes";
import { registerSongBanRoutes } from "./songBanRoutes";
import { registerAiReviewRoutes } from "./aiReviewRoutes";
import { registerPlayLimitRoutes } from "./playLimitRoutes";
import { registerHelperRoutes } from "./helperRoutes";
import { registerProxyRoutes } from "./proxyRoutes";
import { registerCacheRoutes } from "./cacheRoutes";
import { registerLookRoutes } from "./lookRoutes";
import { registerSongLinkRoutes } from "./songLinkRoutes";
import { registerBotProfileRoutes } from "./botProfileRoutes";
import { registerTicketRoutes } from "./ticketRoutes";
import { ticketsOf } from "../tickets";
import { forOwner } from "../ticketPlan";

const log = logger("dashboard");

const setting = readSetting(`${process.cwd()}/data/setting.json`);
/**
 * Never serve these to the dashboard.
 *
 * Credentials moved to `.env`, and AUTH_TOKEN was removed entirely, so a
 * current settings file has none of them. The filter stays anyway: it costs
 * nothing, and it is what stops a file left over from before the move — which
 * is exactly the file most likely to still hold a live token — from being
 * handed to a browser.
 */
const privateGlobalSettingKeys = new Set([
	"TOKEN",
	"TESTING_TOKEN",
	"OAUTH_TOKEN",
	"AUTH_TOKEN",
]);

function publicGlobalSettings(settings: object) {
	return Object.fromEntries(
		Object.entries(settings).filter(
			([key]) => !privateGlobalSettingKeys.has(key),
		),
	);
}

interface JsonSchema {
	properties?: Record<string, { description?: string }>;
	required?: string[];
	[key: string]: unknown;
}

let cachedSettingSchema: JsonSchema | null = null;

/**
 * The settings JSON Schema, minus the secrets, for a dashboard that builds its
 * form from the schema rather than hardcoding a field per setting.
 *
 * Private keys are dropped from `required` as well as `properties`: a form
 * generator that saw them listed as required would demand a field it was never
 * given, and block the whole form.
 *
 * Read once; the file is static at runtime, unlike setting.json which
 * reloadSetting() can refresh.
 */
function publicSettingSchema(): JsonSchema {
	if (cachedSettingSchema) return cachedSettingSchema;
	const raw = JSON.parse(
		readFileSync(`${process.cwd()}/data/settingSchema.json`, "utf8"),
	) as JsonSchema;
	const properties = Object.fromEntries(
		Object.entries(raw.properties ?? {}).filter(
			([key]) => !privateGlobalSettingKeys.has(key),
		),
	);
	const required = (raw.required ?? []).filter(
		(key) => !privateGlobalSettingKeys.has(key),
	);

	// A field the schema describes but the API refuses to write would render as
	// an input that silently does nothing, so warn rather than let them drift
	const writable = new Set(Object.keys(GlobalSettingSchema.shape));
	const undescribed = Object.keys(properties).filter((k) => !writable.has(k));
	if (undescribed.length) {
		log.warn(`settingSchema.json describes fields the API will not accept: ${undescribed.join(", ")}`);
	}

	cachedSettingSchema = { ...raw, properties, required };
	return cachedSettingSchema;
}

/** Public projection of an account for the dashboard. */
function publicAccount(account: {
	id: string;
	type: string;
	displayName: string | null;
	permission: number;
}) {
	return {
		id: account.id,
		type: account.type,
		displayName: account.displayName,
		permission: account.permission,
		isAdmin: (account.permission & Permission.Admin) === Permission.Admin,
		// The pieces of web admin held; all of them for a full admin
		adminFlags: adminFlagsOf(account.permission),
	};
}

/**
 * Makes the whole API. Only that: it runs again each time an update goes in
 * without a restart, so what is done once per start is in host.ts.
 */
export function initServer(client: CustomClient) {
	// An update may have brought a new schema file.
	cachedSettingSchema = null;
	const app = express();
	const jsonParser = bodyParser.json();

	app.use((req, res, next) => {
		const from = Date.now();
		// Taken now: a router further in changes req.path while it runs
		const path = req.path;
		res.on("finish", () => log.debug(`${req.method} ${path} ${res.statusCode} in ${Date.now() - from} ms`));
		next();
	});

	if (setting.RATE_LIMIT > 0) {
		app.use(
			rateLimit({
				windowMs: 5 * 60 * 1000,
				limit: setting.RATE_LIMIT,
				standardHeaders: "draft-7",
				legacyHeaders: false,
			}),
		);
		app.set("trust proxy", 1);
	} else {
		log.info("API rate limit is off");
	}

	// ---- Authentication: passkeys, sessions, Discord linking ----

	app.post(
		"/api/auth/passkey/register/begin",
		jsonParser,
		async (req, res) => {
			const { options, challengeId } = await beginRegistration(
				req.body?.displayName,
			);
			res.json({ challengeId, options });
		},
	);

	app.post(
		"/api/auth/passkey/register/finish",
		jsonParser,
		basicCheckBuilder(["challengeId", "response"]),
		async (req, res) => {
			const result = await finishRegistration(
				req.body.challengeId,
				req.body.response,
			);
			if (!result) return res.sendStatus(400);
			const { token } = await createSession(
				result.accountId,
				req.headers["user-agent"],
			);
			res.json({ token });
		},
	);

	app.post("/api/auth/passkey/login/begin", async (_req, res) => {
		const { options, challengeId } = await beginAuthentication();
		res.json({ challengeId, options });
	});

	app.post(
		"/api/auth/passkey/login/finish",
		jsonParser,
		basicCheckBuilder(["challengeId", "response"]),
		async (req, res) => {
			const result = await finishAuthentication(
				req.body.challengeId,
				req.body.response,
			);
			if (!result) return res.sendStatus(401);
			const { token } = await createSession(
				result.accountId,
				req.headers["user-agent"],
			);
			res.json({ token });
		},
	);

	app.post(
		"/api/auth/passkey/add/begin",
		auth(Permission.User, false),
		async (_req, res) => {
			const account = getRequestAccount(res);
			if (!account) return res.sendStatus(401);
			const { options, challengeId } = await beginAddCredential(
				account.id,
			);
			res.json({ challengeId, options });
		},
	);

	app.post(
		"/api/auth/passkey/add/finish",
		jsonParser,
		auth(Permission.User, false),
		basicCheckBuilder(["challengeId", "response"]),
		async (req, res) => {
			const account = getRequestAccount(res);
			if (!account) return res.sendStatus(401);
			const result = await finishRegistration(
				req.body.challengeId,
				req.body.response,
				account.id,
			);
			return res.sendStatus(result ? 200 : 400);
		},
	);

	app.get("/api/auth/session", auth(Permission.User), (_req, res) => {
		const account = getRequestAccount(res);
		if (!account) return res.sendStatus(401);
		res.json({ account: publicAccount(account) });
	});

	app.post("/api/auth/logout", async (req, res) => {
		const parsed = parseAuthScheme(req.headers.authorization);
		if (parsed?.scheme === "session") await deleteSession(parsed.token);
		res.sendStatus(200);
	});

	// Discord OAuth: log in via linked identity, or link to the current account.
	app.post(
		"/api/auth/discord/callback",
		jsonParser,
		basicCheckBuilder(["code"]),
		async (req, res) => {
			// No auth middleware runs on this route (signing in with Discord
			// needs none), so the session has to be read here. Reading it from
			// res.locals, which only that middleware fills, always came back
			// empty: linking Discord made a second account instead.
			let linkTo: string | undefined;
			const parsed = parseAuthScheme(req.headers.authorization);
			if (parsed?.scheme === "session") {
				const current = await authenticate(req);
				if (current?.type === "web") linkTo = current.id;
			}
			const account = await resolveDiscordLogin(req.body.code, linkTo);
			if (!account) return res.sendStatus(400);
			const { token } = await createSession(
				account.id,
				req.headers["user-agent"],
			);
			res.json({ token, account: publicAccount(account) });
		},
	);

	app.post(
		"/api/auth/discord/unlink",
		auth(Permission.User, false),
		async (_req, res) => {
			const account = getRequestAccount(res);
			if (!account) return res.sendStatus(401);
			await unlinkDiscord(account.id);
			res.sendStatus(200);
		},
	);

	// ---- Logs (admin) ----

	// A part of it, newest or from a line back, and searched (LogQuerySchema).
	// Without a limit it is all that is in memory, as older dashboards ask for it.
	// Oldest first both ways
	app.get("/api/log", auth(Permission.Logs, false), async (req, res) => {
		if (req.query.limit === undefined) {
			return res.json({ content: recentLog().map((entry) => servedEntry(client, entry)) });
		}
		const parsed = LogQuerySchema.safeParse(req.query);
		if (!parsed.success) return res.sendStatus(400);
		const gone = new AbortController();
		res.on("close", () => gone.abort());
		try {
			const guildName = (id: string) => client.guilds.cache.get(id)?.name;
			const { entries, next, oldest } = await searchLog({ ...parsed.data, guildName }, { signal: gone.signal });
			res.json({ content: entries.toReversed().map((entry) => servedEntry(client, entry)), next, oldest, counts: logCounts() });
		} catch (error) {
			log.error("Could not search the log", { error });
			res.sendStatus(500);
		}
	});

	// ---- Player control ----

	app.post(
		"/api/song/edit",
		// A long queue is sent back whole when it is put in another order
		bodyParser.json({ limit: "1mb" }),
		auth(Permission.User),
		basicCheckBuilder(["action", "guildId"]),
		checkPlayerMiddleware(client),
		async (req: Request, res: Response) => {
			const parsed = SongEditRequestSchema.safeParse(req.body);
			if (!parsed.success) {
				log.debug(`Player action "${req.body.action}" refused: the request is malformed`, {
					guild: String(req.body.guildId),
					detail: parsed.error.message,
				});
				return res.sendStatus(400);
			}
			const account = getRequestAccount(res);
			const who = account
				? await dashboardMember(client, account, parsed.data.guildId)
				: undefined;
			const result = await handleSongInterruption(client, parsed.data, who);
			// Everyone watching sees it at once, not at the next look. A volume
			// being dragged comes many times a second, and waits for that look
			if (!isDragging(parsed.data)) nudgePlayer(requestedPlayer(res));
			// A moderation refusal says why, for the dashboard to show
			if (typeof result !== "number") return res.status(result.status).json({ error: result.error });
			return res.sendStatus(result);
		},
	);

	// ---- Scheduled plays ----

	app.post(
		"/api/schedule/add",
		jsonParser,
		auth(Permission.User),
		basicCheckBuilder(["guildId", "url"]),
		checkPlayerMiddleware(client),
		async (req, res) => {
			const parsed = ScheduleAddSchema.safeParse(req.body);
			if (!parsed.success) return res.sendStatus(400);
			const { url, at, queue } = parsed.data;
			const { guildId } = requestedPlayer(res);
			const account = getRequestAccount(res);
			if (!account) return res.sendStatus(401);
			const who = await dashboardMember(client, account, guildId);
			if (who.off("schedule")) return res.status(403).json({ error: "command-off" });
			// A scheduled song cuts in on what plays, as skipping at once does
			if (heldToDjs(guildId, who)) {
				return res.status(403).json({ error: "dj-only" });
			}
			const key = keyOf(requestedPlayer(res));
			const player = queueAt(client, key);
			// A schedule waits in the bot's voice seat, so there has to be one
			if (!player || !connectionAt(key)) return res.sendStatus(409);
			const dashboard = languageText(
				"schedule_from_dashboard",
				player.currentLanguage,
			);
			const result = await requestSchedule({
				guildId,
				voiceKey: key,
				url,
				at: at ?? null,
				channelId: player.channel?.id ?? null,
				createdBy: account.displayName
					? `${account.displayName} (${dashboard})`
					: dashboard,
				language: player.currentLanguage,
				queue,
			});
			if ("error" in result) {
				const status = { not_found: 404, need_time: 422, past: 400, left: 409 }[
					result.error
				];
				return res.status(status).json({ error: result.error });
			}
			return res.json(
				publicSchedules(key).find((e) => e.id === result.entry.id),
			);
		},
	);

	app.post(
		"/api/schedule/respond",
		jsonParser,
		auth(Permission.User),
		basicCheckBuilder(["guildId", "id", "action"]),
		checkPlayerMiddleware(client),
		async (req, res) => {
			const parsed = ScheduleRespondSchema.safeParse(req.body);
			if (!parsed.success) return res.sendStatus(400);
			const { id, action } = parsed.data;
			const { guildId } = requestedPlayer(res);
			const key = keyOf(requestedPlayer(res));
			// Another bot's schedule is not this player's to answer
			if (!publicSchedules(key).some((e) => e.id === id)) return res.sendStatus(404);
			const player = queueAt(client, key);
			const account = getRequestAccount(res);
			if (account && (await dashboardMember(client, account, guildId)).off("schedule")) {
				return res.status(403).json({ error: "command-off" });
			}
			const dashboard = languageText(
				"schedule_from_dashboard",
				player?.currentLanguage ?? Language.English,
			);
			const ok = await respondToSchedule(
				guildId,
				id,
				action === "queue" ? "queued" : "cancelled",
				account?.displayName
					? `${account.displayName} (${dashboard})`
					: dashboard,
			);
			return res.sendStatus(ok ? 200 : 404);
		},
	);

	// ---- The bot's own profile picture ----

	// Open to everyone, signed in or not: the dashboard uses it as its logo
	// and tab icon, on the login page too. It is the same picture anyone sees
	// on the bot's Discord profile, so nothing private is shared.
	app.get("/api/bot/avatar", (_req, res) =>
		res.json({
			avatarUrl:
				client.user?.displayAvatarURL({ size: 256, extension: "png", forceStatic: true }) ?? null,
		}),
	);

	// ---- Overview for the admin dashboard ----

	app.get("/api/admin/status", authAnyAdmin(), async (_req, res) => {
		try {
			return res.json(await collectStatus(client));
		} catch (error) {
			log.error("Failed to collect status", { error });
			return res.sendStatus(500);
		}
	});

	registerJoinRoutes(app, client);
	registerStream(app, client);
	registerPipelineRoutes(app);
	registerServerRoutes(app, client);
	registerSongBanRoutes(app, client);
	registerAiReviewRoutes(app, client);
	registerPlayLimitRoutes(app, client);
	registerModerationRoutes(app, client);
	registerCommandOffRoutes(app, client);
	registerHelperRoutes(app, client);
	registerProxyRoutes(app);
	registerCacheRoutes(app, client);
	registerLookRoutes(app);
	registerSongLinkRoutes(app);
	registerBotProfileRoutes(app, client);
	registerTicketRoutes(app);

	// One-off maintenance windows, scheduled from the Overview. Only under
	// the supervisor: nothing else would start the bot again afterwards.
	app.post("/api/admin/maintenance", jsonParser, auth(Permission.Operate, false), (req, res) => {
		if (!supervised()) return res.status(409).json({ error: "not-supervised" });
		const parsed = MaintenanceScheduleSchema.safeParse(req.body);
		if (!parsed.success) return res.sendStatus(400);
		const { inMinutes, minutes, reason } = parsed.data;
		const start = new Date(Date.now() + inMinutes * 60_000).toISOString();
		scheduleMaintenance({ start, minutes, reason: reason || undefined });
		const account = getRequestAccount(res);
		log.info(`Maintenance scheduled from the dashboard by account ${account?.id} at ${start} for ${minutes} min`);
		return res.json({ start, minutes });
	});

	app.delete("/api/admin/maintenance", auth(Permission.Operate, false), (_req, res) => {
		const cancelled = cancelMaintenance();
		return res.sendStatus(cancelled ? 200 : 404);
	});

	// ---- Global bot configuration (admin-only) ----

	app.get("/api/admin/settings", auth(Permission.GlobalSettings, false), (_req, res) =>
		res.json(publicGlobalSettings(readSetting())),
	);

	// Lets the dashboard build its settings form from the schema instead of
	// hardcoding a field per setting, so a new setting shows up on its own
	app.get(
		"/api/admin/settings/schema",
		auth(Permission.GlobalSettings, false),
		(_req, res) => res.json(publicSettingSchema()),
	);

	app.post(
		"/api/admin/settings",
		jsonParser,
		auth(Permission.GlobalSettings, false),
		(req, res) => {
			const patchResult = GlobalSettingSchema.partial().safeParse(
				req.body,
			);
			if (!patchResult.success) return res.sendStatus(400);
			const unset = unsetKeysFrom(req.body);
			if (unset === null) return res.sendStatus(400);

			// Only accept fields described by settingSchema.json. The current
			// configuration is preserved so undocumented legacy values survive
			// edits. Keys in $unset go back to their defaults.
			const patched = applySettingPatch(
				readSetting() as unknown as Record<string, unknown>,
				// Only keys the request named: partial() fills in nothing
				Object.fromEntries(
					Object.entries(patchResult.data).filter(([key]) => key in req.body),
				),
				unset,
				{
					writable: new Set(Object.keys(GlobalSettingSchema.shape)),
					privateKeys: privateGlobalSettingKeys,
					required: new Set(publicSettingSchema().required ?? []),
				},
			);
			if ("error" in patched) return res.status(400).json({ error: patched.error });
			const nextResult = GlobalSettingSchema.safeParse(patched.next);
			if (!nextResult.success) return res.sendStatus(400);

			// Before the reload, which changes the settings in place
			const changed = changedKeys(readSetting() as unknown as Record<string, unknown>, nextResult.data);
			try {
				writeJsonSync(
					`${process.cwd()}/data/setting.json`,
					nextResult.data,
				);
				if (changed.length) {
					log.info(`Bot settings changed from the dashboard by account ${getRequestAccount(res)?.id}: ${changed.join(", ")}`);
				}
				reloadSetting();
				// Fades live in the sidecar, so a saved change has to be
				// pushed or it would only take effect on the next join. Guilds
				// that were adjusted from the player controls keep their own
				// values; this is the default they started from.
				for (const player of client.player.values()) {
					player.syncFadesWithSetting();
				}
				syncNormalize();
				// So are voice commands' timings, which apply at once.
				syncVoiceTimings();
				return res.json(publicGlobalSettings(nextResult.data));
			} catch (error) {
				log.error("Could not save the global settings", { error });
				return res.sendStatus(500);
			}
		},
	);

	app.post(
		"/api/action",
		jsonParser,
		auth(Permission.Operate, false),
		basicCheckBuilder(["action"]),
		async (req, res) => {
			const who = `by account ${getRequestAccount(res)?.id}`;
			switch (req.body.action as ActionType) {
				case ActionType.ReloadCommands:
					event.emitReloadCommands();
					return res.sendStatus(200);
				case ActionType.ReloadSetting:
					log.info(`Settings reloaded from the dashboard ${who}`);
					reloadSetting();
					syncVoiceTimings();
					return res.sendStatus(200);
				case ActionType.ApplyUpdate:
				case ActionType.Restart: {
					// Exiting is how the bot asks the supervisor to swap; with
					// none, the bot would simply stay down.
					if (!supervised()) return res.status(409).json({ error: "not-supervised" });
					const apply = req.body.action === ActionType.ApplyUpdate;
					// No one is cut off when the release can go in as the bot runs.
					const pending = pendingRelease();
					if (apply && pending && (await tryHotUpgrade())) {
						log.info(`Applied ${versionLabel(pending.sha, pending.tag)} without a restart, from the dashboard ${who}`);
						return res.json({ applied: pending.sha, restarting: false });
					}
					// They were told nobody would be cut off, so ask again rather than restart.
					if (apply && req.body.onlyWithoutRestart === true) return res.status(409).json({ error: "needs-restart" });
					// It may have taken minutes: only what they asked for is applied.
					const same = apply && pendingRelease()?.sha === pending?.sha;
					const applied = same ? requestApply() : null;
					// Without one to apply, the files may still be newer than the code that runs.
					if (apply && !applied && !behindItsFiles()) return res.status(409).json({ error: "nothing-staged" });
					if (!applied) requestRestart();
					log.info(`${applied ? `Applying ${versionLabel(applied.sha, applied.tag)}` : "Restarting"} from the dashboard ${who} (${client.player.size} playing)`);
					res.json({ applied: applied?.sha ?? null });
					setTimeout(() => exitCleanly(0), 1000);
					return;
				}
				default:
					log.warn(`Unknown dashboard action "${req.body.action}"`);
					return res.sendStatus(400);
			}
		},
	);

	app.post(
		"/api/search",
		jsonParser,
		auth(Permission.User),
		basicCheckBuilder(["query"]),
		async (req, res) => {
			// `from` goes on in an earlier search, at the place its `next` gave
			const from = Math.max(Math.trunc(Number(req.body.from)) || 0, 0);
			const limit = Math.min(
				Math.max(Math.trunc(Number(req.body.limit)) || 5, 1),
				20,
			);
			log.debug(`Search for "${req.body.query}"${from ? ` from ${from}` : ""}`);
			const part = await searchYouTubePart(String(req.body.query), from, limit).catch((error) => {
				log.warn(`Could not search YouTube for "${req.body.query}"`, { error });
				return null;
			});
			if (!part || (!from && !part.videos[0])) {
				log.debug(`Search found nothing for "${req.body.query}"`);
				return res.sendStatus(500);
			}
			// `results` backs the dashboard's live search. The flat top-level
			// fields describe the best match and predate it, so they stay for
			// callers that only ever wanted one answer.
			const searched = from ? undefined : part.videos[0];
			return res.json({
				url: searched?.url,
				title: searched?.title,
				durationInSec: searched?.durationInSec,
				next: part.next,
				results: part.videos.map((video) => ({
					url: video.url,
					title: video.title,
					durationInSec: video.durationInSec,
					channel: video.channel.name,
					thumbnail: video.thumbnails[0]?.url ?? null,
				})),
			});
		},
	);

	app.post(
		"/api/getVideoDetail",
		jsonParser,
		auth(Permission.User),
		basicCheckBuilder(["url"]),
		async (req, res) => {
			if (!req.body.url || !isYouTubeVideo(req.body.url)) {
				return res.sendStatus(400);
			}
			try {
				// getYouTubeVideoInfo caches by video ID, with a size cap
				const video = (await getYouTubeVideoInfo(req.body.url))
					.video_details;
				if (!video) return res.sendStatus(404);
				return res.send(JSON.stringify(video));
			} catch {
				res.sendStatus(500);
			}
		},
	);

	// Lets the dashboard show what a playlist link holds before queueing it.
	// A listing costs one InnerTube call per 100 entries, and the same link is
	// usually previewed and then added — so the caching lives in
	// getYouTubePlaylist, where the queueing path goes through it too. Cached
	// here alone, the add would have re-walked every page.
	app.post(
		"/api/getPlaylistDetail",
		jsonParser,
		auth(Permission.User),
		basicCheckBuilder(["url"]),
		async (req, res) => {
			if (req.body.url && isMusicLink(req.body.url)) {
				// A Spotify or Apple Music link, previewed by its songs' names.
				// They have no YouTube link until they are queued, so `url`
				// and `id` are empty.
				const link = await resolveMusicLink(req.body.url);
				if (!link) return res.sendStatus(400);
				try {
					const listing = await readMusicLink(link);
					return res.json({
						url: listing.link.url,
						title: listing.title,
						source: listing.link.service,
						videos: listing.tracks.map((track) => ({
							id: "",
							url: "",
							title: track.title,
							durationInSec: track.durationSec,
							channel: { name: track.artists.join(", "), url: "" },
							thumbnails: [],
						})),
					});
				} catch (error) {
					log.error(`Failed to read ${link.url}`, { error });
					return res.sendStatus(502);
				}
			}
			if (!req.body.url || !isYouTubePlaylist(req.body.url)) {
				return res.sendStatus(400);
			}
			try {
				return res.json(await getYouTubePlaylist(req.body.url));
			} catch (error) {
				log.error(`Failed to read playlist ${req.body.url}`, { error });
				return res.sendStatus(502);
			}
		},
	);

	// Each player's last suggestions, and the songs they were made for
	const SUGGESTION_CACHE_MS = 60_000;
	const suggestionCache = new Map<
		string,
		{ songs: string; at: number; content: Awaited<ReturnType<typeof getSuggestions>> }
	>();

	// Song suggestions for a guild's current/recent tracks (dashboard panel).
	app.get(
		"/api/suggestions/:playerId",
		auth(Permission.User),
		checkPlayerMiddleware(client),
		async (_req, res) => {
			const ref = requestedPlayer(res);
			const key = keyOf(ref);
			// From what this server and the people listening have played,
			// not only the song on now, so it works between songs too
			// Each look costs several YouTube searches, and the dashboard asks
			// every 30 s: reuse the last answer until the songs change
			const player = queueAt(client, key);
			const songs = JSON.stringify([
				player?.nowPlaying?.url ?? null,
				player?.queue.map((item) => item.url) ?? [],
				player?.radioQueue.map((item) => item.url) ?? [],
			]);
			const cached = suggestionCache.get(key);
			if (
				cached &&
				cached.songs === songs &&
				Date.now() - cached.at < SUGGESTION_CACHE_MS
			) {
				return res.json({ content: cached.content });
			}
			const content = await getSuggestions(player, ref.guildId);
			suggestionCache.set(key, { songs, at: Date.now(), content });
			return res.json({ content });
		},
	);

	/** Whose lyrics pick counts: the person's behind the account, when it is linked to one. */
	const lyricsUser = async (res: Response) => {
		const account = getRequestAccount(res);
		return account ? discordIdOf(account) : null;
	};

	// Lyrics for a guild's current track. `link` says which track they belong
	// to, so a dashboard polling across a song change can tell a stale answer
	// from a fresh one. `?q=` replaces the automatic match with a search, for
	// when the title was read wrong. Synced times already include the playing
	// song's lyrics delay, which is echoed as `delayMs` for display. `sources`
	// are all that have lyrics, `source` the one `content` is from, and
	// `?source=` asks for another. `more` says that some have yet to answer.
	// Without `?source=`, what they picked before comes first (`picked` says
	// that there is such a pick), then subtitles in `?lang=`, a language code.
	app.get("/api/lyrics/:playerId", auth(Permission.User), checkPlayerMiddleware(client), async (req, res) => {
		const player = queueAt(client, keyOf(requestedPlayer(res)));
		const track = player?.isPlaying ? player.nowPlaying : null;
		const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
		if (!track && !query) return res.json({ link: null, content: null });
		const wanted = typeof req.query.source === "string" ? req.query.source : null;
		const discordId = await lyricsUser(res);
		const choice = discordId ? readChoice(userSetting(discordId).lyricsChoice) : null;
		const prefs = { choice, language: typeof req.query.lang === "string" ? req.query.lang : null };
		try {
			const { sources, source, lyrics: content, more } = query
				? await findQueryLyrics(query, track?.details.durationInSec, wanted, prefs)
				: await findTrackLyrics(
						{
							url: track!.url,
							title: track!.details.title,
							channel: track!.channel.name,
							durationInSec: track!.details.durationInSec,
						},
						wanted,
						false,
						prefs,
					);
			// A search is still timed against the playing video
			const delayMs = lyricsDelayMs(track?.url, undefined, source ?? undefined);
			return res.json({
				link: track?.url ?? null,
				content: content && delayLyrics(content, delayMs),
				delayMs,
				sources,
				source,
				more: more ?? false,
				picked: choice !== null,
			});
		} catch {
			return res.sendStatus(502);
		}
	});

	// Remembers where someone picked their lyrics from, for every song after
	// this one; null forgets it. `link` is the playing track, whose subtitles
	// the pick may be. `saved` is false for an account of no known person.
	app.post(
		"/api/lyrics/:playerId/source",
		jsonParser,
		auth(Permission.User),
		checkPlayerMiddleware(client),
		basicCheckBuilder(["source"]),
		async (req, res) => {
			const { link, source } = req.body;
			if (source !== null && typeof source !== "string") return res.sendStatus(400);
			const discordId = await lyricsUser(res);
			if (!discordId) return res.json({ saved: false });
			if (source === null) {
				rememberLyrics(discordId, null);
				return res.json({ saved: true });
			}
			const player = queueAt(client, keyOf(requestedPlayer(res)));
			const track = player?.isPlaying ? player.nowPlaying : null;
			const picked = await sourceOf(track && track.url === link ? track.url : null, source);
			if (!picked) return res.sendStatus(409);
			rememberLyrics(discordId, choiceOf(picked));
			return res.json({ saved: true });
		},
	);

	// Sets the playing song's lyrics delay for everyone who plays it, for the
	// lyrics of one `source` (LRCLIB's when left out); a null
	// `delayMs` returns it to LYRICS_DELAY_MS. `link` must name the playing
	// track, so a nudge sent just as the song changed lands on nothing rather
	// than on the next song.
	app.post(
		"/api/lyrics/:playerId/delay",
		jsonParser,
		auth(Permission.User),
		checkPlayerMiddleware(client),
		basicCheckBuilder(["link", "delayMs"]),
		async (req, res) => {
			const { link, delayMs, source } = req.body;
			if (source !== undefined && typeof source !== "string") {
				return res.sendStatus(400);
			}
			if (
				delayMs !== null &&
				(typeof delayMs !== "number" || !Number.isFinite(delayMs))
			) {
				return res.sendStatus(400);
			}
			const player = queueAt(client, keyOf(requestedPlayer(res)));
			const track = player?.isPlaying ? player.nowPlaying : null;
			if (!track || track.url !== link) return res.sendStatus(409);
			if (source !== undefined && !(await isSourceOf(track.url, source))) return res.sendStatus(400);
			return res.json({
				link: track.url,
				delayMs: setLyricsDelayMs(track.url, delayMs, undefined, source),
			});
		},
	);

	app.post(
		"/api/live",
		jsonParser,
		auth(Permission.User),
		basicCheckBuilder(["guildId"]),
		checkGuildMiddleware(client),
		async (_req, res) => {
			return res.sendStatus(200);
		},
	);

	// The players an account may open: the one in their voice channel first,
	// and the others for those with the right to (playerAccess.ts)
	const listPlayers = async (res: Response) => {
		const account = getRequestAccount(res);
		if (!account) return void res.sendStatus(401);
		try {
			return await playersFor(client, account);
		} catch (error) {
			// Not an empty list: the page would say they are not in voice
			log.warn("Could not list the players someone may open", { error });
			res.sendStatus(502);
		}
	};
	app.get("/api/players", auth(Permission.User), async (_req, res) => {
		const players = await listPlayers(res);
		if (players) res.json(players);
	});

	// The same for dashboards from before helpers had a page: the main bot's only
	app.get("/api/playingGuildIds", auth(Permission.User), async (_req, res) => {
		const players = await listPlayers(res);
		if (!players) return;
		res.json({
			content: players.content.filter((player) => !player.helperId).map(({ guildId, guildName }) => ({ id: guildId, name: guildName })),
		});
	});

	app.get(
		"/api/guildIds/all",
		auth(Permission.Servers, false),
		async (_req, res) => {
			const content = (await client.guilds.fetch()).map((v) => ({
				id: v.id,
				name: v.name,
			}));
			res.json({ content });
		},
	);

	app.get("/api/song/get/:playerId", auth(Permission.User), checkPlayerMiddleware(client), async (_req, res) => {
		const account = getRequestAccount(res);
		if (!account) return res.sendStatus(401);
		const ref = requestedPlayer(res);
		const [hides, person] = await Promise.all([hidesFrom(client, account, [ref.guildId]), discordIdOf(account)]);
		return res.json(playerDataFor(playerData(client, ref), ref.guildId, hides, person));
	});

	// What the glow around the playing song's cover moves by, a part at a time
	app.get("/api/song/levels/:playerId", auth(Permission.User), checkPlayerMiddleware(client), async (req, res) => {
		const part = Number(req.query.part ?? 0);
		if (!Number.isInteger(part) || part < 0 || part > 1_000) return res.sendStatus(400);
		const song = queueAt(client, keyOf(requestedPlayer(res)))?.nowPlaying;
		const levels = song?.videoId ? await songLevels(song.videoId, part, song.details.durationInSec) : null;
		res.json({
			// Another song may have started since the page was told of one
			link: song?.url ?? null,
			partMs: LEVEL_PART_MS,
			stepMs: LEVEL_STEP_MS,
			levels: levels?.toString("base64") ?? null,
		});
	});

	// ---- Privacy: what the bot keeps about the linked Discord user ----
	// Keyed by Discord user, as the bot keeps it, so it needs a linked account.

	const privacyUser = async (res: Response) => {
		const account = getRequestAccount(res);
		if (!account) {
			res.sendStatus(401);
			return null;
		}
		const discordId = await getLinkedDiscordId(account.id);
		if (!discordId) {
			res.status(409).json({ error: "discord-not-linked" });
			return null;
		}
		return discordId;
	};

	app.get("/api/privacy", auth(Permission.User, false), async (_req, res) => {
		const userId = await privacyUser(res);
		if (!userId) return;
		res.json(privacyReport(userId));
	});

	app.post(
		"/api/privacy",
		jsonParser,
		auth(Permission.User, false),
		async (req, res) => {
			const parsed = PrivacyUploadSchema.safeParse(req.body);
			if (!parsed.success) return res.sendStatus(400);
			const userId = await privacyUser(res);
			if (!userId) return;
			const { $unset, ...change } = parsed.data;
			const { deleted } = setPrivacy(userId, change, $unset);
			res.json({ ...privacyReport(userId), deleted });
		},
	);

	app.post(
		"/api/privacy/forget",
		jsonParser,
		auth(Permission.User, false),
		async (req, res) => {
			const parsed = PrivacyForgetSchema.safeParse(req.body);
			if (!parsed.success) return res.sendStatus(400);
			const userId = await privacyUser(res);
			if (!userId) return;
			const deleted = forget(userId, parsed.data.what);
			res.json({ ...privacyReport(userId), deleted });
		},
	);

	app.get(
		"/api/privacy/export",
		auth(Permission.User, false),
		async (_req, res) => {
			const account = getRequestAccount(res);
			if (!account) return res.sendStatus(401);
			// Help tickets are kept by dashboard account, not Discord user, so they
			// are exported even without a linked Discord account
			const tickets = ticketsOf(account.id).map(forOwner);
			const userId = await getLinkedDiscordId(account.id);
			if (!userId) {
				res.setHeader("Content-Disposition", `attachment; filename="amhra-help-tickets.json"`);
				return res.json({ helpTickets: tickets });
			}
			res.setHeader("Content-Disposition", `attachment; filename="amhra-data-${userId}.json"`);
			res.json({ ...exportUserData(userId), helpTickets: tickets });
		},
	);

	// ---- Personal settings ----
	// One store with what members set in Discord (/transcript, /voicefeedback,
	// /voicelanguage): data/userSetting.json under their linked Discord id
	// (lib/personalSettings.ts). Without a linked Discord account nothing
	// can be saved, as the bot would never know whose it is.

	/** Their settings, after copying in what the old per-account table held, once. */
	const personalOf = async (accountId: string, discordId: string) => {
		const setting = userSetting(discordId);
		if (!setting.importedAccountSetting) {
			// Tried again next time if the database can't be read now
			const row = await getAccountSetting(accountId).catch(() => undefined);
			// Another request may have finished the import while this one waited
			if (row !== undefined && !userSetting(discordId).importedAccountSetting) {
				const imported = row ? fromAccountSetting(row) : {};
				// What they already chose here wins over the old table
				setUserSetting(discordId, { ...imported, ...userSetting(discordId), importedAccountSetting: true });
			}
		}
		return personalReport(userSetting(discordId));
	};

	app.get(
		"/api/setting",
		auth(Permission.HasSettings, false),
		async (_req, res) => {
			const account = getRequestAccount(res);
			if (!account) return res.sendStatus(401);
			const discordId = await getLinkedDiscordId(account.id);
			const report = discordId
				? await personalOf(account.id, discordId)
				: personalReport({});
			const { values } = report;
			return res.json({
				accountId: account.id,
				linked: !!discordId,
				...report,
				// The names dashboards before personal settings read
				autoSkip: values.startAutoSkip === true,
				loop: values.startLoop === true,
				autoSuggest: values.startRadio === true,
				language: values.language ?? "en",
			});
		},
	);

	app.post(
		"/api/setting",
		jsonParser,
		auth(Permission.HasSettings, false),
		async (req, res) => {
			const parsed = PersonalSettingUploadSchema.safeParse(req.body);
			const account = getRequestAccount(res);
			if (!account) return res.sendStatus(401);
			if (!parsed.success) return res.sendStatus(400);
			const discordId = await getLinkedDiscordId(account.id);
			if (!discordId) return res.status(409).json({ error: "discord-not-linked" });
			await personalOf(account.id, discordId);
			const { autoSuggest, loop, autoSkip, ...patch } = parsed.data;
			const before = userSetting(discordId);
			const next = applyPersonalPatch(before, {
				...(autoSuggest !== undefined && { startRadio: autoSuggest }),
				...(loop !== undefined && { startLoop: loop }),
				...(autoSkip !== undefined && { startAutoSkip: autoSkip }),
				...patch,
			} as PersonalPatch);
			replaceUserSetting(discordId, next);
			// The recogniser hears them in their one language from their next word
			if (pinnedLanguage(next.voiceLanguages) !== pinnedLanguage(before.voiceLanguages)) {
				const running = runningSidecar();
				running?.send({ type: "setMemberLanguage", userId: discordId, language: pinnedLanguage(next.voiceLanguages) });
			}
			const report = personalReport(next);
			return res.json({ accountId: account.id, linked: true, ...report });
		},
	);

	return app;
}
