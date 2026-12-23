import type { Account } from "@prisma/client";
import type { Express } from "express";
import bodyParser from "body-parser";
import type { CustomClient } from "../custom";
import { Permission } from "../db/account";
import { allExtraQueues } from "../voice/queues";
import { helperPlayers } from "../fleet/players";
import { GLOBAL_SERVER_ID } from "../guildSetting";
import { logger } from "../log/logger";
import { holdsChunk, managesServer, type ServerActor } from "../serverSettingPlan";
import { addBan, editBan, levelBans, removeBan, skipNowBanned } from "../songBan";
import { checkBanRequest, MAX_BANS_PER_LEVEL, videoToLookUp, type BanRequest } from "../songBanPlan";
import { getVideoInfo } from "../voice/core";
import { getYouTubeVideoId } from "../youtube";
import { auth, getRequestAccount } from "./auth";
import { accountAuthor, modLog } from "../modLog";
import { everywhere, SERVER_ID, serverActorFor, storeId } from "./serverRoutes";

const log = logger("dashboard");

/**
 * Song bans for the dashboard: GET to list, POST to add, POST to /bans/:banId to change
 * one (pattern, end, reason), DELETE to lift.
 *
 * Anyone who may open a server's settings may see its bans; changing them
 * takes the "bans" flag or the Playback chunk (server admins hold both).
 * "global" is every server, and only web admins with the Servers flag reach it.
 */

/** May change bans at this level. */
const mayEditBans = (actor: ServerActor) => holdsChunk(actor, "playback") || actor.flags.has("bans");

function bansView(id: string, actor: ServerActor) {
	return {
		id,
		canEdit: mayEditBans(actor),
		max: MAX_BANS_PER_LEVEL,
		bans: levelBans(storeId(id)),
		// A server's people should see what the whole bot bans too, read-only,
		// but not which of the bot's admins set it
		global: id === "global" ? [] : levelBans(GLOBAL_SERVER_ID).map(({ by: _by, editedBy: _editedBy, ...rest }) => rest),
	};
}

const BAN_ID = /^[\w-]{1,64}$/;

/** A video's title, to show which song a video ban is; null if it cannot be looked up. */
export async function titleOf(videoId: string) {
	const info = await getVideoInfo(`https://www.youtube.com/watch?v=${videoId}`).catch(() => null);
	return info?.video_details.title ?? null;
}

/** How the person who made a change is shown. */
export const byName = (account: Account | null | undefined) =>
	account?.displayName ?? `account ${account?.id.slice(0, 8) ?? "?"}`;

export function registerSongBanRoutes(app: Express, client: CustomClient) {
	const jsonParser = bodyParser.json();
	const allPlayers = () => [...client.player.values(), ...allExtraQueues(), ...helperPlayers.values()];

	app.get("/api/servers/:id/bans", auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id)) return res.sendStatus(400);
		const actor = await serverActorFor(client, res, id);
		if (!actor || !managesServer(actor)) return res.sendStatus(403);
		return res.json(bansView(id, actor));
	});

	app.post("/api/servers/:id/bans", jsonParser, auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id)) return res.sendStatus(400);
		const actor = await serverActorFor(client, res, id);
		if (!actor || !mayEditBans(actor)) return res.sendStatus(403);

		const checked = checkBanRequest((req.body ?? {}) as BanRequest, getYouTubeVideoId);
		if ("error" in checked) return res.status(400).json({ error: checked.error });
		const account = getRequestAccount(res);
		// The title is only for showing which song a video ban is
		const title = checked.kind === "video" ? await titleOf(checked.videoId) : null;
		try {
			const ban = addBan(storeId(id), checked, {
				by: byName(account),
				title,
			});
			if (!ban) return res.status(409).json({ error: "full" });
			log.info(`Song ban ${ban.id} (${ban.kind}) added${everywhere(id)} by account ${account?.id}`, { guild: id });
			if (id !== "global") {
				modLog(id, "ban_added", {
					...accountAuthor(account),
					...(ban.kind === "video"
						? { title: ban.title ?? ban.value, url: `https://www.youtube.com/watch?v=${ban.value}` }
						: { detail: ban.value }),
					...(ban.reason ? { detail: ban.kind === "video" ? ban.reason : `${ban.value} · ${ban.reason}` } : {}),
				});
			}
			skipNowBanned(allPlayers(), storeId(id));
			return res.json(bansView(id, actor));
		} catch (error) {
			log.error("Failed to save a song ban", { error });
			return res.sendStatus(500);
		}
	});

	app.post("/api/servers/:id/bans/:banId", jsonParser, auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		const banId = req.params.banId as string;
		if (!SERVER_ID.test(id) || !BAN_ID.test(banId)) return res.sendStatus(400);
		const actor = await serverActorFor(client, res, id);
		if (!actor || !mayEditBans(actor)) return res.sendStatus(403);
		const body = (req.body ?? {}) as Record<string, unknown>;
		const change: { value?: unknown; until?: unknown; reason?: unknown } = {};
		for (const key of ["value", "until", "reason"] as const) if (key in body) change[key] = body[key];
		const account = getRequestAccount(res);
		// Only a video ban moved to another video needs its title looked up
		const old = levelBans(storeId(id)).find((ban) => ban.id === banId);
		const videoId = videoToLookUp(old, change.value, getYouTubeVideoId);
		const title = videoId ? await titleOf(videoId) : null;
		try {
			const edited = editBan(storeId(id), banId, change, getYouTubeVideoId, { by: byName(account), title });
			if (!edited) return res.sendStatus(404);
			if ("error" in edited) return res.status(edited.error === "full" ? 409 : 400).json(edited);
			log.info(`Song ban ${banId} changed${everywhere(id)} by account ${account?.id}`, { guild: id });
			if (id !== "global") {
				modLog(id, "ban_changed", {
					...accountAuthor(account),
					...(edited.kind === "video"
						? { title: edited.title ?? edited.value, url: `https://www.youtube.com/watch?v=${edited.value}` }
						: { detail: edited.value }),
				});
			}
			skipNowBanned(allPlayers(), storeId(id));
			return res.json(bansView(id, actor));
		} catch (error) {
			log.error("Failed to change a song ban", { error });
			return res.sendStatus(500);
		}
	});

	app.delete("/api/servers/:id/bans/:banId", auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		const banId = req.params.banId as string;
		if (!SERVER_ID.test(id) || !BAN_ID.test(banId)) return res.sendStatus(400);
		const actor = await serverActorFor(client, res, id);
		if (!actor || !mayEditBans(actor)) return res.sendStatus(403);
		try {
			const lifted = levelBans(storeId(id)).find((ban) => ban.id === banId);
			if (!removeBan(storeId(id), banId)) return res.sendStatus(404);
			log.info(`Song ban ${banId} lifted${everywhere(id)} by account ${getRequestAccount(res)?.id}`, { guild: id });
			if (id !== "global") {
				modLog(id, "ban_lifted", {
					...accountAuthor(getRequestAccount(res)),
					...(lifted?.kind === "video"
						? { title: lifted.title ?? lifted.value, url: `https://www.youtube.com/watch?v=${lifted.value}` }
						: lifted
							? { detail: lifted.value }
							: {}),
				});
			}
			return res.json(bansView(id, actor));
		} catch (error) {
			log.error("Failed to lift a song ban", { error });
			return res.sendStatus(500);
		}
	});
}
