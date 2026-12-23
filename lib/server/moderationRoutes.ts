import type { Account } from "@prisma/client";
import type { GuildMember } from "discord.js";
import type { Express } from "express";
import bodyParser from "body-parser";
import { getLinkedDiscordId } from "../auth/discord";
import type { CustomClient } from "../custom";
import { hasPermission, Permission } from "../db/account";
import { GLOBAL_SERVER_ID } from "../guildSetting";
import { addBlock, levelBlocks, memberBlockFor, removeBlock } from "../memberBlock";
import { memberNowOrLast } from "../memberNow";
import { logger } from "../log/logger";
import { COMMAND_GROUP_KEYS, COMMAND_GROUPS, commandsIn, mayTurnOff } from "../commandOffPlan";
import { commandOff, memberIsDj } from "../moderation";
import { checkBlockRequest, LOG_KINDS, MAX_BLOCKS_PER_LEVEL, type BlockRequest, type MemberBlock } from "../moderationPlan";
import { accountAuthor, modLog, readModLog } from "../modLog";
import { linkOwner } from "../dashboardLinkOwner";
import { memberActor } from "../serverAccess";
import { holdsChunk, type ServerActor } from "../serverSettingPlan";
import { auth, getRequestAccount } from "./auth";
import { everywhere, SERVER_ID, serverActorFor, storeId } from "./serverRoutes";
import type { DashboardMember } from "./songEdit";

const log = logger("dashboard");

/**
 * Moderation for the dashboard: members blocked from the bot, the moderation
 * log, and a member search to pick whom to block.
 *
 *   GET    /api/servers/:id/blocks            the level's blocks (and the whole bot's, read-only)
 *   POST   /api/servers/:id/blocks            block someone: { userId, until, reason, commands? }
 *   DELETE /api/servers/:id/blocks/:blockId   lift a block
 *   GET    /api/servers/:id/modlog            the server's log, newest first
 *   GET    /api/servers/:id/members?q=        up to 10 members whose name starts with q
 *
 * Seeing a server's log, and blocking someone from the whole bot, take the
 * Moderation chunk. Blocking them from some commands (`commands`), seeing the
 * blocks and the member search are also for those with the "commands" flag.
 * "global" is every server: only web admins with the Servers flag reach it,
 * and it has blocks but no log.
 */

/** Block people from the whole bot, and see the log. */
const mayBlock = (actor: ServerActor) => holdsChunk(actor, "moderation");
/** Block people from some commands: also those who may turn commands off (lib/commandOffPlan.ts). */
const mayBlockCommands = (actor: ServerActor) => mayBlock(actor) || mayTurnOff(actor);
/** Whether they may set, replace or lift this block: one from the whole bot takes the Moderation chunk. */
const mayTouch = (actor: ServerActor, block: { commands?: string[] }) => (block.commands ? mayBlockCommands(actor) : mayBlock(actor));

/** What a block says in the moderation log besides whom and until when. */
const blockDetail = ({ commands, reason }: Pick<MemberBlock, "commands" | "reason">) =>
	[commandsIn(commands ?? []).map((command) => `/${command}`).join(" "), reason].filter(Boolean).join(" · ");

/** How the person who made a change is shown. */
const byName = (account: Account | null | undefined) =>
	account?.displayName ?? `account ${account?.id.slice(0, 8) ?? "?"}`;

function blocksView(id: string, actor: ServerActor) {
	return {
		id,
		canEdit: mayBlockCommands(actor),
		/** May block from the whole bot, and lift such blocks */
		canBlockAll: mayBlock(actor),
		groups: COMMAND_GROUP_KEYS.map((group) => ({ id: group, commands: COMMAND_GROUPS[group] })),
		max: MAX_BLOCKS_PER_LEVEL,
		blocks: levelBlocks(storeId(id)),
		global: id === "global" ? [] : levelBlocks(GLOBAL_SERVER_ID),
	};
}

const BLOCK_ID = /^[\w-]{1,64}$/;

/** Who a dashboard account is to a server's moderation, for the player controls. */
export async function dashboardMember(
	client: CustomClient,
	account: Account,
	guildId: string,
): Promise<DashboardMember> {
	const author = accountAuthor(account);
	// The bot's own admins run the player as they always have
	if (hasPermission(account, Permission.Admin)) {
		return { discordId: null, dj: true, blocked: false, off: () => false, author };
	}
	// A /dashboard link is held to the rules of the member it was made for
	const discordId =
		account.type === "web"
			? await getLinkedDiscordId(account.id).catch(() => null)
			: linkOwner(account.id);
	// Nobody known is still held to what is off for everyone
	const off = (member: GuildMember | null) => (command: string) => !!commandOff(guildId, discordId, command, member);
	if (!discordId) return { discordId: null, dj: false, blocked: false, off: off(null), author };
	const member = await memberNowOrLast(client, guildId, discordId);
	return {
		discordId,
		dj: memberIsDj(member),
		blocked: !!memberBlockFor(guildId, discordId),
		off: off(member),
		author,
	};
}

export function registerModerationRoutes(app: Express, client: CustomClient) {
	const jsonParser = bodyParser.json();

	app.get("/api/servers/:id/blocks", auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id)) return res.sendStatus(400);
		const actor = await serverActorFor(client, res, id);
		if (!actor || !mayBlockCommands(actor)) return res.sendStatus(403);
		return res.json(blocksView(id, actor));
	});

	app.post("/api/servers/:id/blocks", jsonParser, auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id)) return res.sendStatus(400);
		const actor = await serverActorFor(client, res, id);
		if (!actor || !mayBlockCommands(actor)) return res.sendStatus(403);
		const checked = checkBlockRequest((req.body ?? {}) as BlockRequest, Date.now());
		if ("error" in checked) return res.status(400).json({ error: checked.error });
		const account = getRequestAccount(res);
		if (!mayTouch(actor, checked)) return res.status(403).json({ error: "whole-bot" });
		// A new block takes the old one's place, which has to be theirs to take
		const mayReplace = () => {
			const old = levelBlocks(storeId(id)).find((block) => block.userId === checked.userId);
			return !old || mayTouch(actor, old);
		};
		if (!mayReplace()) return res.status(403).json({ error: "whole-bot" });
		if (checked.userId === client.user?.id) return res.status(400).json({ error: "bad-user" });
		try {
			const user = await client.users.fetch(checked.userId).catch(() => null);
			// Nobody blocks a server's administrator from the server's own page
			if (id !== "global") {
				const guild = client.guilds.cache.get(id);
				const member = guild ? await guild.members.fetch(checked.userId).catch(() => null) : null;
				if (member && guild && (member.id === guild.ownerId || member.permissions.has("Administrator"))) {
					return res.status(400).json({ error: "admin" });
				}
				// Nor from commands someone who may turn those back on
				if (checked.commands && member && mayTurnOff(memberActor(member))) {
					return res.status(400).json({ error: "exempt" });
				}
			}
			// Asked again: one may have been made while Discord was answering
			if (!mayReplace()) return res.status(403).json({ error: "whole-bot" });
			const block = addBlock(storeId(id), checked, { by: byName(account), name: user?.username ?? null });
			if (!block) return res.status(409).json({ error: "full" });
			const from = block.commands ? ` from ${commandsIn(block.commands).join(", ")}` : "";
			log.info(`Member ${block.userId} blocked${from}${everywhere(id)} by account ${account?.id}`, { guild: id });
			if (id !== "global") {
				modLog(id, "blocked", {
					userId: block.userId,
					...accountAuthor(account),
					until: block.until,
					...(blockDetail(block) ? { detail: blockDetail(block) } : {}),
				});
			}
			return res.json(blocksView(id, actor));
		} catch (error) {
			log.error("Failed to block a member", { error });
			return res.sendStatus(500);
		}
	});

	app.delete("/api/servers/:id/blocks/:blockId", auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		const blockId = req.params.blockId as string;
		if (!SERVER_ID.test(id) || !BLOCK_ID.test(blockId)) return res.sendStatus(400);
		const actor = await serverActorFor(client, res, id);
		if (!actor || !mayBlockCommands(actor)) return res.sendStatus(403);
		try {
			const block = levelBlocks(storeId(id)).find((each) => each.id === blockId);
			if (block && !mayTouch(actor, block)) return res.status(403).json({ error: "whole-bot" });
			const lifted = removeBlock(storeId(id), blockId);
			if (!lifted) return res.sendStatus(404);
			const account = getRequestAccount(res);
			log.info(`Block ${blockId} lifted${everywhere(id)} by account ${account?.id}`, { guild: id });
			if (id !== "global") {
				const detail = blockDetail({ commands: lifted.commands });
				modLog(id, "unblocked", { userId: lifted.userId, ...accountAuthor(account), ...(detail ? { detail } : {}) });
			}
			return res.json(blocksView(id, actor));
		} catch (error) {
			log.error("Failed to lift a block", { error });
			return res.sendStatus(500);
		}
	});

	app.get("/api/servers/:id/modlog", auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id) || id === "global") return res.sendStatus(400);
		const actor = await serverActorFor(client, res, id);
		if (!actor || !mayBlock(actor)) return res.sendStatus(403);
		const entries = readModLog(id);
		// Names for the members the entries name, where the bot knows them
		const guild = client.guilds.cache.get(id);
		const names: Record<string, string> = {};
		for (const entry of entries) {
			if (!entry.userId || entry.userId in names) continue;
			const member = guild?.members.cache.get(entry.userId);
			const user = member?.user ?? client.users.cache.get(entry.userId);
			if (user) names[entry.userId] = member?.displayName ?? user.username;
		}
		return res.json({ id, kinds: LOG_KINDS, entries, names });
	});

	app.get("/api/servers/:id/members", auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id) || id === "global") return res.sendStatus(400);
		const actor = await serverActorFor(client, res, id);
		if (!actor || !mayBlockCommands(actor)) return res.sendStatus(403);
		const query = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 32) : "";
		const guild = client.guilds.cache.get(id);
		if (!guild || !query) return res.json({ members: [] });
		try {
			const found = await guild.members.search({ query, limit: 10 });
			return res.json({
				members: found
					.filter((member) => !member.user.bot)
					.map((member) => ({
						id: member.id,
						name: member.displayName,
						username: member.user.username,
						avatar: member.displayAvatarURL({ size: 64 }),
					})),
			});
		} catch (error) {
			log.error("Failed to search members", { error });
			return res.sendStatus(500);
		}
	});
}
