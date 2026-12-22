import type { Account } from "@prisma/client";
import type { Express, Response } from "express";
import bodyParser from "body-parser";
import type { CustomClient } from "../custom";
import { hasPermission, Permission } from "../db/account";
import { GLOBAL_SERVER_ID } from "../guildSetting";
import { logger } from "../log/logger";
import { aiReviewLevel, modelConfigured } from "../aiReview";
import { isAllowed } from "../aiReviewPlan";
import { addLimit, editLimit, levelLimits, removeLimit } from "../playLimit";
import { checkLimitRequest, MAX_LIMITS_PER_LEVEL, type LimitRequest } from "../playLimitPlan";
import { holdsChunk, managesServer, type ServerActor } from "../serverSettingPlan";
import { getVideoInfo } from "../voice/core";
import { getYouTubeVideoId } from "../youtube";
import { auth, getRequestAccount } from "./auth";
import { everywhere, SERVER_ID, serverActorFor, storeId } from "./serverRoutes";

const log = logger("dashboard");

/**
 * Play limits for the dashboard (lib/playLimitPlan.ts):
 *
 * GET    /api/servers/:id/limits             this level's limits, and all servers' on a server
 * POST   /api/servers/:id/limits             add: { kind, value, max, periodMs, countIn, reason? }
 * POST   /api/servers/:id/limits/:limitId    change one, with the same body
 * DELETE /api/servers/:id/limits/:limitId    remove one
 *
 * Changing them takes the Playback chunk; "global" takes the Servers flag.
 * A topic limit on a server needs AI review allowed there, since it asks
 * the bot's model about every song; on "global" it takes the AiReview flag.
 */

const LIMIT_ID = /^[\w-]{1,64}$/;

const mayEdit = (actor: ServerActor) => holdsChunk(actor, "playback");

/**
 * Whether topic limits may be set here. Every server's topic limits make the
 * model judge every song on every server, so "global" takes the AiReview flag,
 * the same as switching AI review on.
 */
export const topicsAllowed = (id: string, account: Account | null | undefined) =>
	id === "global"
		? !!account && account.type === "web" && hasPermission(account, Permission.AiReview)
		: isAllowed(aiReviewLevel(id), aiReviewLevel(GLOBAL_SERVER_ID));

function limitsView(id: string, actor: ServerActor, account: Account | null | undefined) {
	return {
		id,
		canEdit: mayEdit(actor),
		max: MAX_LIMITS_PER_LEVEL,
		topicsAllowed: topicsAllowed(id, account),
		modelReady: modelConfigured(),
		limits: levelLimits(storeId(id)),
		// Without who set them: a server's people need not know the bot's admins
		global: id === "global" ? [] : levelLimits(GLOBAL_SERVER_ID).map(({ by: _by, editedBy: _editedBy, ...rest }) => rest),
	};
}

async function titleOf(videoId: string) {
	const info = await getVideoInfo(`https://www.youtube.com/watch?v=${videoId}`).catch(() => null);
	return info?.video_details.title ?? null;
}

const byName = (account: Account | null | undefined) =>
	account?.displayName ?? `account ${account?.id.slice(0, 8) ?? "?"}`;

export function registerPlayLimitRoutes(app: Express, client: CustomClient) {
	const jsonParser = bodyParser.json();

	app.get("/api/servers/:id/limits", auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id)) return res.sendStatus(400);
		const actor = await serverActorFor(client, res, id);
		if (!actor || !managesServer(actor)) return res.sendStatus(403);
		return res.json(limitsView(id, actor, getRequestAccount(res)));
	});

	/** Add (no limitId) or change one limit. */
	const save = async (id: string, limitId: string | null, body: LimitRequest, res: Response) => {
		const actor = await serverActorFor(client, res, id);
		if (!actor || !mayEdit(actor)) return res.sendStatus(403);
		const checked = checkLimitRequest(body, id === "global" ? "global" : "server", getYouTubeVideoId);
		if ("error" in checked) return res.status(400).json({ error: checked.error });
		const account = getRequestAccount(res);
		if (checked.kind === "topic" && !topicsAllowed(id, account)) return res.status(403).json({ error: "ai-not-allowed" });
		const title = checked.kind === "video" ? await titleOf(checked.value) : null;
		try {
			const extra = { by: byName(account), title };
			const saved = limitId ? editLimit(storeId(id), limitId, checked, extra) : addLimit(storeId(id), checked, extra);
			if (!saved) return limitId ? res.sendStatus(404) : res.status(409).json({ error: "full" });
			log.info(`Play limit ${saved.id} ${limitId ? "changed" : "added"}${everywhere(id)} by account ${account?.id}`, { guild: id });
			return res.json(limitsView(id, actor, account));
		} catch (error) {
			log.error("Failed to save a play limit", { error });
			return res.sendStatus(500);
		}
	};

	app.post("/api/servers/:id/limits", jsonParser, auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id)) return res.sendStatus(400);
		return save(id, null, (req.body ?? {}) as LimitRequest, res);
	});

	app.post("/api/servers/:id/limits/:limitId", jsonParser, auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		const limitId = req.params.limitId as string;
		if (!SERVER_ID.test(id) || !LIMIT_ID.test(limitId)) return res.sendStatus(400);
		return save(id, limitId, (req.body ?? {}) as LimitRequest, res);
	});

	app.delete("/api/servers/:id/limits/:limitId", auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		const limitId = req.params.limitId as string;
		if (!SERVER_ID.test(id) || !LIMIT_ID.test(limitId)) return res.sendStatus(400);
		const actor = await serverActorFor(client, res, id);
		if (!actor || !mayEdit(actor)) return res.sendStatus(403);
		try {
			if (!removeLimit(storeId(id), limitId)) return res.sendStatus(404);
			log.info(`Play limit ${limitId} removed${everywhere(id)} by account ${getRequestAccount(res)?.id}`, { guild: id });
			return res.json(limitsView(id, actor, getRequestAccount(res)));
		} catch (error) {
			log.error("Failed to remove a play limit", { error });
			return res.sendStatus(500);
		}
	});
}
