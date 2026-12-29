import {
	ChannelType,
	PermissionFlagsBits,
	type Guild,
	type GuildBasedChannel,
	type GuildChannel,
	type GuildMember,
} from "discord.js";
import type { Express, Response } from "express";
import bodyParser from "body-parser";
import { getLinkedDiscordId, getLinkedUserGuilds } from "../auth/discord";
import type { CustomClient } from "../custom";
import {
	ADMIN_FLAGS,
	adminFlagsOf,
	hasPermission,
	Permission,
	withAdminFlags,
	type AdminFlag,
} from "../db/account";
import { prisma } from "../db/core";
import {
	allGuildSettings,
	GLOBAL_SERVER_ID,
	guildSetting,
	replaceGuildSetting,
} from "../guildSetting";
import { logger } from "../log/logger";
import { accountActor, accountMember, memberActor } from "../serverAccess";
import { serverValue } from "../serverSetting";
import {
	applyServerPatch,
	baseValue,
	holdsChunk,
	isServerSettingKey,
	managesRoles,
	managesServer,
	mayChange,
	NO_FLAGS,
	ROLE_FLAGS,
	SERVER_CHUNK_KEYS,
	SERVER_CHUNKS,
	SERVER_SETTING_KEYS,
	refuseChannels,
	SERVER_SETTINGS,
	storedValue,
	type ServerActor,
	type ServerSettingKey,
	type StoredLevel,
} from "../serverSettingPlan";
import { namesUnreadReason } from "../mention/messageContent";
import { readSetting } from "../setting";
import { alwaysOnLimit } from "../voice/alwaysOnSetting";
import { applyGuildListening } from "../voice/voiceCommands";
import { guildListens } from "../voice/voiceSetting";
import { nativeVoiceActive, syncNormalize } from "../voice/native";
import { auth, getRequestAccount } from "./auth";
import { byPlace, categoryOf } from "./channelPlace";

const log = logger("dashboard");

/**
 * Server settings and who may change them, for the dashboard.
 *
 * Three kinds of people come through here (lib/serverSettingPlan.ts):
 * web admins, who reach every server and the every-server level, joined or
 * not; a server's administrators; and members whose roles were given flags.
 */

/** A server id as the routes take it: a Discord id, or "global" for every server. */
export const SERVER_ID = /^(global|\d{5,25})$/;

export const storeId = (id: string) => (id === "global" ? GLOBAL_SERVER_ID : id);

/** Says so in the log when a change is for every server; otherwise the line has the server's id. */
export const everywhere = (id: string) => (id === "global" ? " for every server" : "");

const settingJson = () => readSetting() as unknown as Record<string, unknown>;

/**
 * The server's text channels, for the channel settings: only to those who may
 * change them, and of those only the channels they can see themselves.
 * `viewer` is the member behind the account; administrators see every channel.
 */
function textChannelsFor(guild: Guild | undefined, actor: ServerActor, viewer: GuildMember | null) {
	if (!guild || !holdsChunk(actor, "moderation")) return [];
	const everything = actor.webAdmin || actor.admin;
	if (!everything && !viewer) return [];
	return guild.channels.cache
		.filter((channel) => channel.isTextBased() && !channel.isThread() && !channel.isVoiceBased())
		.filter((channel) => everything || !!channel.permissionsFor(viewer!)?.has(PermissionFlagsBits.ViewChannel))
		.sort((a, b) => byPlace(a as GuildChannel, b as GuildChannel))
		.map((channel) => ({ id: channel.id, name: channel.name, category: categoryOf(channel) }));
}

/** Everything the dashboard draws one server's settings page from. */
function serverView(client: CustomClient, id: string, actor: ServerActor, viewer: GuildMember | null) {
	const scope = id === "global" ? "global" : "server";
	const global = guildSetting(GLOBAL_SERVER_ID) as StoredLevel;
	const stored = guildSetting(storeId(id)) as StoredLevel;
	const guild = scope === "server" ? client.guilds.cache.get(id) : undefined;
	return {
		id,
		scope,
		name: guild?.name ?? null,
		joined: !!guild,
		actor: { webAdmin: actor.webAdmin, admin: actor.admin, flags: [...actor.flags] },
		canManageRoles: scope === "server" && managesRoles(actor),
		canLock: actor.webAdmin,
		chunks: SERVER_CHUNK_KEYS.map((chunk) => ({
			id: chunk,
			...SERVER_CHUNKS[chunk],
			editable: holdsChunk(actor, chunk),
		})),
		settings: SERVER_SETTING_KEYS.map((key) => {
			const spec = SERVER_SETTINGS[key];
			const base = baseValue(key, settingJson());
			// What applies with nothing chosen at this level, and where it comes from
			const fromGlobal = scope === "server" && global[key] !== undefined;
			return {
				key,
				chunk: spec.chunk,
				type: spec.type,
				label: spec.label,
				description: spec.description,
				min: spec.min ?? null,
				// 24/7 channels: as many as there are bots in the server
				max: spec.type === "channel" ? (guild ? alwaysOnLimit(guild.id) : null) : (spec.max ?? null),
				options: spec.options ?? null,
				optionLabels: spec.optionLabels ?? null,
				// Why the setting cannot work as things stand, whatever it is set to
				note: settingNote(client, key, guild, scope === "server" ? (storedValue(key, stored) ?? null) : null),
				value: storedValue(key, stored) ?? null,
				inherited: (fromGlobal ? global[key] : base) ?? null,
				inheritedFrom: fromGlobal ? "global" : "default",
				effective: (scope === "server" ? serverValue(id, key) : (stored[key] ?? base)) ?? null,
				locked: global.locked?.includes(key)
					? "global"
					: scope === "server" && stored.locked?.includes(key)
						? "server"
						: null,
				// A server's own value does nothing while the key is locked for all servers
				editable:
					mayChange(actor, key, global, scope === "server" ? stored : {}) &&
					!(scope === "server" && global.locked?.includes(key)),
			};
		}),
		// This level's own locks, also where the key is locked for all servers as well
		serverLocked: scope === "server" ? (stored.locked ?? []) : (global.locked ?? []),
		roles: scope === "server" ? (stored.roles ?? {}) : {},
		roleFlags: ROLE_FLAGS,
		// The server's roles, to pick from; none for a server the bot is not in
		guildRoles: guild
			? guild.roles.cache
					.filter((role) => role.id !== guild.id && !role.managed)
					.sort((a, b) => b.position - a.position)
					.map((role) => ({ id: role.id, name: role.name, color: role.hexColor }))
			: [],
		// The server's text channels, for the channel settings
		guildChannels: textChannelsFor(guild, actor, viewer),
		// The voice channels this person may pick from, for settings that pick some (24/7 mode)
		voiceChannels: guild
			? guild.channels.cache
					.filter((channel) => mayPick(channel, actor, viewer))
					.sort((a, b) => byPlace(a as GuildChannel, b as GuildChannel))
					.map((channel) => ({ id: channel.id, name: channel.name, category: categoryOf(channel) }))
			: [],
	};
}

/**
 * Whether someone may see and pick this channel for a setting: a plain voice
 * channel (a stage takes the bot in as audience, where nobody hears it), seen
 * by admins whole, and by a voice-chunk holder only where Discord lets them
 * see it. Nobody else gets the server's channel list.
 */
function mayPick(
	channel: GuildBasedChannel,
	actor: ServerActor,
	viewer: GuildMember | null,
) {
	if (channel.type !== ChannelType.GuildVoice) return false;
	if (actor.webAdmin || actor.admin) return true;
	if (!holdsChunk(actor, "voice") || !viewer) return false;
	return !!channel.permissionsFor(viewer)?.has(PermissionFlagsBits.ViewChannel);
}

/** What stops a setting from working on this bot: a code for translations, and its English. */
function settingNote(
	client: CustomClient,
	key: ServerSettingKey,
	guild: Guild | undefined,
	value: unknown,
): { code: string; text: string } | null {
	if (SERVER_SETTINGS[key].type === "channel") {
		if (!guild || !Array.isArray(value)) return null;
		const channels = value.map((id: string) => guild.channels.cache.get(id));
		if (channels.some((channel) => !channel?.isVoiceBased())) {
			return { code: "channelsGone", text: "One of these channels no longer exists." };
		}
		if (channels.some((channel) => channel?.type !== ChannelType.GuildVoice)) {
			return { code: "channelsStage", text: "One of these is a stage channel, where the bots cannot play." };
		}
		if (channels.some((channel) => channel?.isVoiceBased() && !channel.joinable)) {
			return { code: "channelsLocked", text: "The main bot may not join one of these channels." };
		}
		if (channels.length > alwaysOnLimit(guild.id)) {
			return { code: "channelsOver", text: "There are more channels here than bots in this server, so some stay empty." };
		}
		return null;
	}
	if (key === "normalizeVolume" && value === true && !nativeVoiceActive()) {
		return { code: "needsRust", text: "Not working: it needs the bot's Rust voice engine (USE_RUST_VOICE), which is off." };
	}
	if (key !== "mentionByName") return null;
	if (settingJson().MENTION_COMMANDS === false) {
		return { code: "mentionsOff", text: "Not working: mention commands are off for the whole bot (MENTION_COMMANDS)." };
	}
	if (!settingJson().VOICE_INTENT_MODEL_URL) {
		return { code: "noModel", text: "Not working: it needs the model (VOICE_INTENT_MODEL_URL) to tell which messages are meant for the bot." };
	}
	return namesUnreadReason(client);
}

/** Push a saved change to what is running, where it would otherwise wait. */
function applyLive(client: CustomClient, id: string, before: Map<string, boolean>) {
	const guildIds = id === "global" ? [...client.guilds.cache.keys()] : [id];
	for (const guildId of guildIds) {
		const guild = client.guilds.cache.get(guildId);
		if (guild && before.get(guildId) !== guildListens(guildId)) {
			applyGuildListening(guild, guildListens(guildId));
		}
		// An untouched player follows the new fades; an adjusted one keeps its own
		client.player.get(guildId)?.syncFadesWithSetting();
	}
	syncNormalize(id === "global" ? undefined : id);
}

/** Who the signed-in account is to a server, or to "global"; null when signed out. */
export async function serverActorFor(
	client: CustomClient,
	res: Response,
	id: string,
): Promise<ServerActor | null> {
	const account = getRequestAccount(res);
	if (!account) return null;
	if (id === "global") {
		return {
			webAdmin: hasPermission(account, Permission.Servers),
			admin: false,
			flags: NO_FLAGS,
		};
	}
	return accountActor(client, account, id);
}

export function registerServerRoutes(app: Express, client: CustomClient) {
	const jsonParser = bodyParser.json();

	const actorFor = (res: Response, id: string) => serverActorFor(client, res, id);
	// Who the account is in the server, where the actor alone does not say
	// enough: which channels (text for moderation, voice for 24/7) a member
	// who is no admin may see. Holding neither chunk, no channel list is drawn.
	const viewerFor = async (res: Response, id: string, actor: ServerActor) => {
		const account = getRequestAccount(res);
		if (!account || id === "global" || actor.webAdmin || actor.admin) return null;
		if (!holdsChunk(actor, "moderation") && !holdsChunk(actor, "voice")) return null;
		return accountMember(client, account, id);
	};

	// The servers this account may change settings in
	app.get("/api/servers", auth(Permission.User, false), async (_req, res) => {
		const account = getRequestAccount(res);
		if (!account) return res.sendStatus(401);
		try {
			if (hasPermission(account, Permission.Servers)) {
				const joined = client.guilds.cache.map((guild) => ({
					id: guild.id,
					name: guild.name as string | null,
					joined: true,
				}));
				// Servers set up ahead of the bot joining, or after it left
				const known = new Set(joined.map((guild) => guild.id));
				const others = Object.keys(allGuildSettings())
					.filter((id) => id !== GLOBAL_SERVER_ID && !known.has(id))
					.map((id) => ({ id, name: null, joined: false }));
				return res.json({ webAdmin: true, content: [...joined, ...others] });
			}
			// The linked Discord id once, then every server at the same time
			const discordId = account.type === "web" ? await getLinkedDiscordId(account.id) : null;
			if (!discordId) return res.json({ webAdmin: false, content: [] });
			const guilds = (await getLinkedUserGuilds(account.id)) ?? [];
			const listed = await Promise.all(
				guilds.map(async ({ id }) => {
					const guild = client.guilds.cache.get(id);
					if (!guild) return null;
					const member =
						guild.members.cache.get(discordId) ??
						(await guild.members.fetch(discordId).catch(() => null));
					return member && managesServer(memberActor(member))
						? { id, name: guild.name, joined: true }
						: null;
				}),
			);
			const content = listed.filter((entry) => entry !== null);
			return res.json({ webAdmin: false, content });
		} catch (error) {
			log.error("Failed to list manageable servers", { error });
			return res.sendStatus(500);
		}
	});

	app.get("/api/servers/:id/settings", auth(Permission.User, false), async (req, res) => {
		const id = req.params.id as string;
		if (!SERVER_ID.test(id)) return res.sendStatus(400);
		const actor = await actorFor(res, id);
		if (!actor || !managesServer(actor)) return res.sendStatus(403);
		return res.json(serverView(client, id, actor, await viewerFor(res, id, actor)));
	});

	app.post(
		"/api/servers/:id/settings",
		jsonParser,
		auth(Permission.User, false),
		async (req, res) => {
			const id = req.params.id as string;
			if (!SERVER_ID.test(id)) return res.sendStatus(400);
			const actor = await actorFor(res, id);
			if (!actor || !managesServer(actor)) return res.sendStatus(403);

			const body = (req.body ?? {}) as Record<string, unknown>;
			const isList = (value: unknown): value is string[] =>
				Array.isArray(value) && value.every((item) => typeof item === "string");
			const values = body.values ?? {};
			if (typeof values !== "object" || values === null || Array.isArray(values)) {
				return res.sendStatus(400);
			}
			if (body.$unset !== undefined && !isList(body.$unset)) return res.sendStatus(400);
			if (body.locked !== undefined && !isList(body.locked)) return res.sendStatus(400);
			// @everyone (whose id is the server's) and bot-managed roles are not given flags
			const roleIds = [body.roles, body.rolePatch].flatMap((table) =>
				typeof table === "object" && table !== null ? Object.keys(table) : [],
			);
			if (roleIds.length) {
				const guild = client.guilds.cache.get(id);
				const refused = roleIds.find(
					(roleId) => roleId === id || guild?.roles.cache.get(roleId)?.managed,
				);
				if (refused) return res.status(400).json({ error: `Role ${refused} cannot be given flags` });
			}

			const global = guildSetting(GLOBAL_SERVER_ID) as StoredLevel;
			const patched = applyServerPatch(
				guildSetting(storeId(id)) as StoredLevel,
				{
					values: values as Record<string, unknown>,
					unset: body.$unset as string[] | undefined,
					roles: body.roles as Record<string, unknown> | undefined,
					rolePatch: body.rolePatch as Record<string, unknown> | undefined,
					locked: body.locked as string[] | undefined,
				},
				actor,
				id === "global" ? "global" : "server",
				global,
			);
			if ("error" in patched) {
				return res.status(patched.status).json({ error: patched.error });
			}
			// A channel setting takes this server's voice channels that this person
			// may see, as many as it has bots
			const viewer = await viewerFor(res, id, actor);
			for (const key of Object.keys(values)) {
				if (!isServerSettingKey(key) || SERVER_SETTINGS[key].type !== "channel") continue;
				const chosen = storedValue(key, patched.next) as string[];
				const before = (storedValue(key, guildSetting(storeId(id)) as StoredLevel) ?? []) as string[];
				const limit = alwaysOnLimit(id);
				const refused = refuseChannels(chosen, before, limit, (channelId) => {
					const channel = client.guilds.cache.get(id)?.channels.cache.get(channelId);
					return !!channel && mayPick(channel, actor, viewer);
				});
				if (refused === "unknown") {
					return res.status(400).json({ error: `${key} must be voice channels in this server` });
				}
				if (refused === "tooMany") {
					return res.status(400).json({ error: `This server has ${limit} bot(s), so up to ${limit} 24/7 channel(s)` });
				}
			}
			try {
				const before = new Map(
					[...client.guilds.cache.keys()].map((guildId) => [guildId, guildListens(guildId)]),
				);
				replaceGuildSetting(storeId(id), patched.next);
				applyLive(client, id, before);
				log.info(`Server settings changed${everywhere(id)} by account ${getRequestAccount(res)?.id}`, { guild: id });
				return res.json(serverView(client, id, actor, viewer));
			} catch (error) {
				log.error("Failed to save server settings", { error });
				return res.sendStatus(500);
			}
		},
	);

	// ---- Who is a web admin, and of what ----

	app.get("/api/admin/accounts", auth(Permission.ManageAdmins, false), async (_req, res) => {
		const self = getRequestAccount(res)?.id;
		try {
			const accounts = await prisma.account.findMany({
				where: { type: "web" },
				include: { discord: { select: { username: true } } },
				orderBy: { createdAt: "asc" },
			});
			return res.json({
				flags: Object.keys(ADMIN_FLAGS),
				content: accounts.map((account) => ({
					id: account.id,
					displayName: account.displayName,
					discordUsername: account.discord?.username ?? null,
					createdAt: account.createdAt,
					flags: adminFlagsOf(account.permission),
					self: account.id === self,
				})),
			});
		} catch (error) {
			log.error("Failed to list accounts", { error });
			return res.sendStatus(500);
		}
	});

	app.post(
		"/api/admin/accounts/:id/flags",
		jsonParser,
		auth(Permission.ManageAdmins, false),
		async (req, res) => {
			const flags: unknown = req.body?.flags;
			if (
				!Array.isArray(flags) ||
				!flags.every((flag): flag is AdminFlag => Object.hasOwn(ADMIN_FLAGS, flag))
			) {
				return res.sendStatus(400);
			}
			const id = req.params.id as string;
			// Nobody changes their own flags: whoever is managing admins stays
			// one, so the bot cannot be left with nobody able to.
			if (id === getRequestAccount(res)?.id) {
				return res.status(409).json({ error: "own-account" });
			}
			try {
				const account = await prisma.account.findUnique({ where: { id } });
				if (!account || account.type !== "web") return res.sendStatus(404);
				// Only flags you hold are yours to give or take, and an account
				// holding a flag you lack is not yours to edit.
				const mine = adminFlagsOf(getRequestAccount(res)!.permission);
				const theirs = adminFlagsOf(account.permission);
				const changed = (Object.keys(ADMIN_FLAGS) as AdminFlag[]).filter(
					(flag) => theirs.includes(flag) !== flags.includes(flag),
				);
				if (changed.some((flag) => !mine.includes(flag)) || theirs.some((flag) => !mine.includes(flag))) {
					return res.status(403).json({ error: "beyond-own-flags" });
				}
				const permission = withAdminFlags(account.permission, flags);
				await prisma.account.update({ where: { id }, data: { permission } });
				log.info(`Admin flags of account ${id} set to [${flags.join(", ")}] by account ${getRequestAccount(res)?.id}`);
				return res.json({ id, flags: adminFlagsOf(permission) });
			} catch (error) {
				log.error("Failed to change admin flags", { error });
				return res.sendStatus(500);
			}
		},
	);
}
