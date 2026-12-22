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
	replaceAiReviewLevel,
	reviewWithRules,
} from "../aiReview";
import {
	checkRules,
	isAllowed,
	makeCooldown,
	rulesFor,
	TEST_COOLDOWN_MS,
	type AiReviewLevel,
} from "../aiReviewPlan";
import { auth, getRequestAccount } from "./auth";
import { everywhere, SERVER_ID, serverActorFor, storeId } from "./serverRoutes";

const log = logger("dashboard");

/**
 * AI song review for the dashboard (lib/aiReviewPlan.ts).
 *
 * GET  /api/servers/:id/ai-review       what is set, and what this account may change
 * POST /api/servers/:id/ai-review       { allowed?, enabled?, rules? }
 * POST /api/servers/:id/ai-review/test  { title, channel? }: try the rules on one song,
 *                                       once per TEST_COOLDOWN_MS an account (429 too-soon)
 *
 * `allowed` takes the AiReview web admin flag. `enabled` and a server's
 * `rules` take the Playback chunk, and only once the server is allowed.
 * On "global", `allowed` lets every server use it and `rules` apply to every
 * server's review; both take the AiReview flag.
 */

type Access = { view: boolean; allow: boolean; edit: boolean };

const MAX_TEST_TEXT = 300;

export function registerAiReviewRoutes(app: Express, client: CustomClient) {
	const jsonParser = bodyParser.json();
	// Each test asks the model afresh, so one account can't loop it
	const testCooldown = makeCooldown(TEST_COOLDOWN_MS);

	const accessFor = async (res: Response, id: string): Promise<Access | null> => {
		const account = getRequestAccount(res);
		if (!account) return null;
		const flag = account.type === "web" && hasPermission(account, Permission.AiReview);
		if (id === "global") return { view: flag, allow: flag, edit: flag };
		const actor = await serverActorFor(client, res, id);
		const allowed = isAllowed(aiReviewLevel(id), aiReviewLevel(GLOBAL_SERVER_ID));
		return {
			view: flag || (!!actor && managesServer(actor)),
			allow: flag,
			edit: flag || (allowed && !!actor && holdsChunk(actor, "playback")),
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
			rules: own.rules ?? [],
			globalRules: server ? [] : (global.rules ?? []),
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
		if ("rules" in body) {
			if (!mayEdit) return res.status(403).json({ error: "not-allowed" });
			const rules = checkRules(body.rules);
			if ("error" in rules) return res.status(400).json(rules);
			if (rules.length) next.rules = rules;
			else delete next.rules;
		}
		try {
			replaceAiReviewLevel(storeId(id), next);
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
}
