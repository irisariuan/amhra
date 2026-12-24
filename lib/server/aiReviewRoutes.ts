import type { Express, Response } from "express";
import bodyParser from "body-parser";
import type { CustomClient } from "../custom";
import { hasPermission, Permission } from "../db/account";
import { GLOBAL_SERVER_ID } from "../guildSetting";
import { logger } from "../log/logger";
import { holdsChunk, managesServer } from "../serverSettingPlan";
import {
	aiReviewLevel,
	modelConfigured,
	recentReviews,
	removeOverride,
	replaceAiReviewLevel,
	reviewAhead,
	reviewWithRules,
	setOverride,
	skipNowBlocked,
} from "../aiReview";
import {
	checkRules,
	DEFAULT_AHEAD,
	isAhead,
	isAllowed,
	makeCooldown,
	MAX_AHEAD,
	MAX_OVERRIDES,
	rulesFor,
	TEST_COOLDOWN_MS,
	type AiReviewLevel,
} from "../aiReviewPlan";
import { helperPlayers } from "../fleet/players";
import { accountAuthor, modLog } from "../modLog";
import { allExtraQueues } from "../voice/queues";
import { getYouTubeVideoId } from "../youtube";
import { auth, getRequestAccount } from "./auth";
import { byName, titleOf } from "./songBanRoutes";
import { everywhere, SERVER_ID, serverActorFor, storeId } from "./serverRoutes";

const log = logger("dashboard");

/**
 * AI song review for the dashboard (lib/aiReviewPlan.ts).
 *
 * GET  /api/servers/:id/ai-review       what is set, and what this account may change
 * POST /api/servers/:id/ai-review       { allowed?, enabled?, ahead?, rules? }
 * POST /api/servers/:id/ai-review/test  { title, channel? }: try the rules on one song,
 *                                       once per TEST_COOLDOWN_MS an account (429 too-soon)
 * POST /api/servers/:id/ai-review/overrides           { video, allow }: a song always or never plays
 * DELETE /api/servers/:id/ai-review/overrides/:videoId  the AI decides that song again
 *
 * `allowed` takes the AiReview web admin flag. `enabled`, `ahead` (how many
 * queued songs are reviewed ahead of time) and a server's `rules` take the
 * Playback chunk, and only once the server is allowed.
 * Overrides take what `rules` take.
 * On "global", `allowed` lets every server use it and `rules` and overrides
 * apply to every server's review; all take the AiReview flag.
 */

type Access = {
	view: boolean;
	allow: boolean;
	edit: boolean;
	/** May open the server's moderation log, which the list of recent answers draws on */
	log: boolean;
};

const MAX_TEST_TEXT = 300;
const VIDEO_ID = /^[\w-]{11}$/;

export function registerAiReviewRoutes(app: Express, client: CustomClient) {
	const jsonParser = bodyParser.json();
	const allPlayers = () => [...client.player.values(), ...allExtraQueues(), ...helperPlayers.values()];
	// Each test asks the model afresh, so one account can't loop it
	const testCooldown = makeCooldown(TEST_COOLDOWN_MS);

	const accessFor = async (res: Response, id: string): Promise<Access | null> => {
		const account = getRequestAccount(res);
		if (!account) return null;
		const flag = account.type === "web" && hasPermission(account, Permission.AiReview);
		if (id === "global") return { view: flag, allow: flag, edit: flag, log: false };
		const actor = await serverActorFor(client, res, id);
		const allowed = isAllowed(aiReviewLevel(id), aiReviewLevel(GLOBAL_SERVER_ID));
		return {
			view: flag || (!!actor && managesServer(actor)),
			allow: flag,
			edit: flag || (allowed && !!actor && holdsChunk(actor, "playback")),
			log: !!actor && holdsChunk(actor, "moderation"),
		};
	};

	const view = (id: string, access: Access) => {
		const global = aiReviewLevel(GLOBAL_SERVER_ID);
		const own = aiReviewLevel(storeId(id));
		const server = id === "global";
		return {
			id,
			scope: server ? "global" : "server",
			modelReady: modelConfigured(),
			// On a server: its own switch, null when it follows the every-server one
			allowed: own.allowed ?? null,
			allowedForAll: global.allowed ?? false,
			effectiveAllowed: server ? (global.allowed ?? false) : isAllowed(own, global),
			enabled: server ? null : own.enabled === true,
			// How many queued songs are reviewed ahead: null when never set; each server sets its own
			ahead: server ? null : (own.ahead ?? null),
			defaultAhead: DEFAULT_AHEAD,
			maxAhead: MAX_AHEAD,
			rules: own.rules ?? [],
			globalRules: server ? [] : (global.rules ?? []),
			overrides: own.overrides ?? [],
			// Which of the bot's admins set it is not for a server to see, as with bans
			globalOverrides: server ? [] : (global.overrides ?? []).map(({ by: _by, ...rest }) => rest),
			maxOverrides: MAX_OVERRIDES,
			// What the AI said lately, to decide otherwise; "global" has no songs of its own
			recent: access.log ? recentReviews(id) : [],
			canAllow: access.allow,
			canEdit: access.edit,
		};
	};

	app.get("/api/servers/:id/ai-review", auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id)) return res.sendStatus(400);
		const access = await accessFor(res, id);
		if (!access?.view) return res.sendStatus(403);
		return res.json(view(id, access));
	});

	app.post("/api/servers/:id/ai-review", jsonParser, auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id)) return res.sendStatus(400);
		const access = await accessFor(res, id);
		if (!access?.view) return res.sendStatus(403);
		const body = (req.body ?? {}) as Record<string, unknown>;
		const next: AiReviewLevel = { ...aiReviewLevel(storeId(id)) };

		if ("allowed" in body) {
			if (!access.allow) return res.status(403).json({ error: "needs-ai-review-flag" });
			// On a server, null goes back to following the every-server switch
			if (body.allowed === null && id !== "global") delete next.allowed;
			else if (typeof body.allowed === "boolean") next.allowed = body.allowed;
			else return res.sendStatus(400);
		}
		// Whether they may edit is judged after an allow in the same request
		const allowedNow =
			id === "global" || isAllowed(next, aiReviewLevel(GLOBAL_SERVER_ID));
		const mayEdit = access.allow || (access.edit && allowedNow);
		if ("enabled" in body) {
			if (id === "global") return res.status(400).json({ error: "Every server switches it on for itself" });
			if (!mayEdit) return res.status(403).json({ error: "not-allowed" });
			if (typeof body.enabled !== "boolean") return res.sendStatus(400);
			next.enabled = body.enabled;
		}
		if ("ahead" in body) {
			if (id === "global") return res.status(400).json({ error: "Every server sets it for itself" });
			if (!mayEdit) return res.status(403).json({ error: "not-allowed" });
			if (!isAhead(body.ahead)) return res.sendStatus(400);
			next.ahead = body.ahead;
		}
		if ("rules" in body) {
			if (!mayEdit) return res.status(403).json({ error: "not-allowed" });
			const rules = checkRules(body.rules);
			if ("error" in rules) return res.status(400).json(rules);
			if (rules.length) next.rules = rules;
			else delete next.rules;
		}
		try {
			replaceAiReviewLevel(storeId(id), next);
			// Songs already waiting are reviewed as it now stands
			for (const player of allPlayers()) if (id === "global" || player.guildId === id) reviewAhead(player);
			log.info(`AI review changed${everywhere(id)} by account ${getRequestAccount(res)?.id}`, { guild: id });
			return res.json(view(id, (await accessFor(res, id)) ?? access));
		} catch (error) {
			log.error("Failed to save AI review settings", { error });
			return res.sendStatus(500);
		}
	});

	app.post("/api/servers/:id/ai-review/test", jsonParser, auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id)) return res.sendStatus(400);
		const access = await accessFor(res, id);
		if (!access?.edit && !access?.allow) return res.sendStatus(403);
		const { title, channel } = (req.body ?? {}) as Record<string, unknown>;
		if (typeof title !== "string" || !title.trim() || title.length > MAX_TEST_TEXT) return res.sendStatus(400);
		if (channel !== undefined && channel !== null && (typeof channel !== "string" || channel.length > MAX_TEST_TEXT)) {
			return res.sendStatus(400);
		}
		const own = aiReviewLevel(storeId(id));
		const rules = id === "global" ? (own.rules ?? []) : rulesFor(own, aiReviewLevel(GLOBAL_SERVER_ID));
		if (!rules.length) return res.status(409).json({ error: "no-rules" });
		if (!modelConfigured()) return res.status(409).json({ error: "no-model" });
		const account = getRequestAccount(res);
		if (!account || !testCooldown.take(account.id)) return res.status(429).json({ error: "too-soon" });
		// Not cached: a made-up title is no song, and should not stand for one
		const verdict = await reviewWithRules(
			{ title: title.trim(), channel: typeof channel === "string" ? channel.trim() : null },
			rules,
			false,
		);
		if (!verdict) return res.status(504).json({ error: "no-answer" });
		return res.json({ verdict, rules });
	});

	app.post("/api/servers/:id/ai-review/overrides", jsonParser, auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id)) return res.sendStatus(400);
		const access = await accessFor(res, id);
		if (!access?.edit) return res.status(403).json({ error: "not-allowed" });
		const { video, allow } = (req.body ?? {}) as Record<string, unknown>;
		if (typeof allow !== "boolean" || typeof video !== "string") return res.sendStatus(400);
		const text = video.trim();
		const videoId = VIDEO_ID.test(text) ? text : getYouTubeVideoId(text);
		if (!videoId) return res.status(400).json({ error: "bad-video" });
		const level = storeId(id);
		const old = aiReviewLevel(level).overrides?.find((entry) => entry.videoId === videoId);
		const known =
			old?.title ?? (id === "global" ? undefined : recentReviews(id).find((entry) => entry.videoId === videoId)?.title);
		const title = known ?? (await titleOf(videoId));
		// Any word of eleven letters looks like a video id: one typed bare has to be a real video
		if (text === videoId && !title && !old) return res.status(400).json({ error: "bad-video" });
		const account = getRequestAccount(res);
		try {
			const saved = setOverride(level, {
				videoId,
				...(title ? { title } : {}),
				allow,
				by: byName(account),
				at: Date.now(),
			});
			if (!saved) return res.status(409).json({ error: "full" });
			log.info(`Song ${videoId} set to ${allow ? "always" : "never"} play${everywhere(id)} by account ${account?.id}`, { guild: id });
			if (id !== "global") {
				modLog(id, allow ? "review_allowed" : "review_blocked", {
					...accountAuthor(account),
					title: title ?? videoId,
					url: `https://www.youtube.com/watch?v=${videoId}`,
				});
			}
			if (!allow) skipNowBlocked(allPlayers(), level, videoId);
			return res.json(view(id, access));
		} catch (error) {
			log.error("Failed to save an AI review override", { error });
			return res.sendStatus(500);
		}
	});

	app.delete("/api/servers/:id/ai-review/overrides/:videoId", auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		const videoId = req.params.videoId as string;
		if (!SERVER_ID.test(id) || !VIDEO_ID.test(videoId)) return res.sendStatus(400);
		const access = await accessFor(res, id);
		if (!access?.edit) return res.status(403).json({ error: "not-allowed" });
		const account = getRequestAccount(res);
		try {
			const removed = removeOverride(storeId(id), videoId);
			if (!removed) return res.sendStatus(404);
			log.info(`Song ${videoId} left to AI review again${everywhere(id)} by account ${account?.id}`, { guild: id });
			if (id !== "global") {
				modLog(id, "review_cleared", {
					...accountAuthor(account),
					title: removed.title ?? videoId,
					url: `https://www.youtube.com/watch?v=${videoId}`,
				});
			}
			return res.json(view(id, access));
		} catch (error) {
			log.error("Failed to remove an AI review override", { error });
			return res.sendStatus(500);
		}
	});
}
