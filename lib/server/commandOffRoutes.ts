import bodyParser from "body-parser";
import type { Guild } from "discord.js";
import type { Express } from "express";
import { offLevel, setOff } from "../commandOff";
import {
	COMMAND_GROUP_KEYS,
	COMMAND_GROUPS,
	commandsIn,
	MAX_OFF_ROLES,
	mayTurnOff,
	offOf,
	parseOff,
	parseTarget,
} from "../commandOffPlan";
import type { CustomClient } from "../custom";
import { Permission } from "../db/account";
import { GLOBAL_SERVER_ID, guildSetting } from "../guildSetting";
import { logger } from "../log/logger";
import { accountAuthor, modLog } from "../modLog";
import { flagsFor, type ServerActor } from "../serverSettingPlan";
import { auth, getRequestAccount } from "./auth";
import { everywhere, SERVER_ID, serverActorFor, storeId } from "./serverRoutes";

const log = logger("dashboard");

/**
 * Turning commands off for everyone or a role, for the dashboard (rules in
 * lib/commandOffPlan.ts). One person is blocked from commands instead
 * (moderationRoutes.ts).
 *
 *   GET  /api/servers/:id/commands   the groups, and what is off for whom
 *   POST /api/servers/:id/commands   { target, off }: the whole new list for one target
 *
 * Takes the "commands" flag in the server, or being an administrator there.
 * "global" is every server: only web admins with the Servers flag reach it,
 * and it has no roles.
 */

function commandsView(id: string) {
	const level = offLevel(storeId(id));
	return {
		id,
		max: MAX_OFF_ROLES,
		groups: COMMAND_GROUP_KEYS.map((group) => ({ id: group, commands: COMMAND_GROUPS[group] })),
		everyone: level.everyone ?? [],
		roles: level.roles ?? {},
		// Off for everyone in every server: shown there, not changed there
		global: id === "global" ? [] : (offLevel(GLOBAL_SERVER_ID).everyone ?? []),
	};
}

/**
 * Whether a role is one the server's choices do not hold: an administrator's,
 * or one that may turn commands off itself. Turning something off for it would
 * do nothing, so it is refused rather than kept.
 */
function exemptRole(guild: Guild | undefined, id: string, roleId: string) {
	return (
		!!guild?.roles.cache.get(roleId)?.permissions.has("Administrator") ||
		flagsFor([roleId], guildSetting(id).roles).has("commands")
	);
}

export function registerCommandOffRoutes(app: Express, client: CustomClient) {
	const allowed = (actor: ServerActor | null) => !!actor && mayTurnOff(actor);

	app.get("/api/servers/:id/commands", auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id)) return res.sendStatus(400);
		if (!allowed(await serverActorFor(client, res, id))) return res.sendStatus(403);
		return res.json(commandsView(id));
	});

	app.post("/api/servers/:id/commands", bodyParser.json(), auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id)) return res.sendStatus(400);
		if (!allowed(await serverActorFor(client, res, id))) return res.sendStatus(403);
		const target = parseTarget(req.body?.target);
		const off = parseOff(req.body?.off);
		if (!target || !off) return res.status(400).json({ error: "bad-request" });
		if (target.kind === "role" && id === "global") return res.status(400).json({ error: "bad-request" });
		// @everyone is a role too, by the server's id: it has its own target
		if (target.kind === "role" && target.id === id) return res.status(400).json({ error: "bad-request" });
		try {
			const guild = client.guilds.cache.get(id);
			// Turning back on is always let through, to clear out an old choice
			if (off.length && target.kind === "role" && exemptRole(guild, id, target.id)) return res.status(400).json({ error: "exempt" });
			const level = storeId(id);
			const before = commandsIn(offOf(offLevel(level), target));
			if (!setOff(level, target, off)) return res.status(409).json({ error: "full" });
			const now = commandsIn(off);
			const turnedOff = now.filter((command) => !before.includes(command));
			const turnedOn = before.filter((command) => !now.includes(command));
			if (turnedOff.length || turnedOn.length) {
				const account = getRequestAccount(res);
				const role = target.kind === "role" ? (guild?.roles.cache.get(target.id)?.name ?? target.id) : "everyone";
				log.info(`Commands off for @${role}${everywhere(id)}: ${now.join(", ") || "none"}, by account ${account?.id}`, { guild: id });
				if (id !== "global") {
					const note = (kind: "commands_off" | "commands_on", commands: string[]) => {
						if (!commands.length) return;
						const list = commands.map((command) => `/${command}`).join(" ");
						modLog(id, kind, { ...accountAuthor(account), detail: `@${role}: ${list}` });
					};
					note("commands_off", turnedOff);
					note("commands_on", turnedOn);
				}
			}
			return res.json(commandsView(id));
		} catch (error) {
			log.error("Failed to change which commands are off", { error });
			return res.sendStatus(500);
		}
	});
}
