/**
 * Which value a server runs with, and who may change it.
 *
 * Three levels can each say something about a setting:
 *
 *   global   what a web admin set for every server
 *   server   what one server set for itself (or a web admin set for it)
 *   member   what someone picks while using the bot (/loop, /radio, ...)
 *
 * The most specific one wins, so a server's choice beats the global one, and
 * a member's command beats both. A web admin can lock a setting, for every
 * server or for one: a global lock makes every server run the global value,
 * and either lock stops everyone below a web admin from changing it.
 *
 * This file only decides. lib/serverSetting.ts reads the stored choices and
 * lib/serverAccess.ts works out who is asking.
 */

/** The languages the bot has texts in. Mirrors `Language`, without Unsupported. */
export const SERVER_LANGUAGES = ["en", "zhTw", "ja", "ko"] as const;
export type ServerLanguage = (typeof SERVER_LANGUAGES)[number];

/**
 * When a bot goes back to its 24/7 channel by itself. A restart is not one of
 * them: it always does then.
 */
export const RETURN_CAUSES = ["connection", "session", "disconnect", "move", "leave"] as const;
export type ReturnCause = (typeof RETURN_CAUSES)[number];

/** Everything a server can set for itself. */
export interface ServerValues {
	/** Listen for the bot's name in this guild's voice channels. */
	voiceCommands?: boolean;
	/** Join a member's voice channel as they enter it, when in no other. */
	autoJoin?: boolean;
	/** Answer members who @mention the bot. */
	mentionCommands?: boolean;
	/** Also answer plain messages that name the bot without tagging it. */
	mentionByName?: boolean;
	/** Leave after this long with nothing playing, in milliseconds. */
	autoLeaveMs?: number;
	/** Leave after this long alone in the channel, in milliseconds. */
	autoLeaveAloneMs?: number;
	/** What every volume is multiplied by. */
	volumeModifier?: number;
	/** Play every song at about the same loudness. */
	normalizeVolume?: boolean;
	/** Overlap between one track and the next, in milliseconds. */
	crossfadeMs?: number;
	/** Overlap when a listener skips, in milliseconds. */
	skipFadeMs?: number;
	/** Schedule a premiere to cut in when it starts, instead of queueing it. */
	autoSchedulePremieres?: boolean;
	/** The language members are answered in; unset, each member's own. */
	language?: ServerLanguage;
	/** Start with loop on. */
	loop?: boolean;
	/** Start with skipping non-music parts on. */
	autoSkip?: boolean;
	/** Start with radio on: suggest songs when the queue runs out. */
	radio?: boolean;
	/** Songs one person may have waiting in the queue at once; 0 for no limit. */
	queueLimit?: number;
	/** Longest song that may play, in minutes; 0 for no limit. */
	maxSongMinutes?: number;
	/** Only DJs skip, stop, disconnect, reorder, remove others' songs, change mix tracks or the volume, or schedule songs; others vote to skip. */
	djOnly?: boolean;
	/** Share of listeners, in percent, whose votes skip a song; 0 skips at once. */
	voteSkipPercent?: number;
	/** Seconds one person waits between adding songs; 0 for none. */
	playCooldownSec?: number;
	/** The text channels commands work in; empty or unset, every channel. */
	musicChannels?: string[];
	/** Highest volume, in percent, anyone may set; unset for none. */
	maxVolume?: number;
	/** The text channel moderation events are posted in; unset, none. */
	modLogChannel?: string;
	/** Pass over songs YouTube marks as age-restricted. */
	blockAgeRestricted?: boolean;
	/** 24/7 mode: stay in voice and keep the radio going when nobody queues. */
	alwaysOn?: boolean;
	/**
	 * The voice channels 24/7 mode keeps, one bot in each; unset, the main bot
	 * stays wherever it is. A single id is how it was stored before there could
	 * be several: read it through {@link storedValue}.
	 */
	alwaysOnChannel?: string[];
	/** When a bot goes back to its 24/7 channel by itself. */
	alwaysOnReturn?: ReturnCause[];
}

export type ServerSettingKey = keyof ServerValues;

/**
 * Settings come in chunks, and the right to change them is given a chunk at a
 * time, so a role can be trusted with one area and not the rest.
 */
export const SERVER_CHUNKS = {
	voice: {
		label: "Voice",
		description: "Listening in voice channels, joining them and when to leave.",
	},
	chat: {
		label: "Chat",
		description: "Answering @mentions and the bot's name, and the language answers come in.",
	},
	playback: {
		label: "Playback",
		description: "Volume, fades between tracks and premieres.",
	},
	starting: {
		label: "Starting choices",
		description: "What every session starts with. Members can change these while they listen.",
	},
	moderation: {
		label: "Moderation",
		description: "Limits on what members queue, DJ rules, vote-skip, where commands work, blocking members and the moderation log.",
	},
} as const;
export type ServerChunk = keyof typeof SERVER_CHUNKS;
export const SERVER_CHUNK_KEYS = Object.keys(SERVER_CHUNKS) as ServerChunk[];

/**
 * What a role can be given in a server: one flag per chunk, to change its
 * settings; "dj", to skip, stop and set the volume when only DJs may;
 * "players", to open the players of voice channels they are not in;
 * "commands", to turn commands off for others (lib/commandOffPlan.ts);
 * "bans", to ban songs and lift song bans; and
 * "roles", to change which roles hold which flags.
 */
export const ROLE_FLAGS = [...SERVER_CHUNK_KEYS, "dj", "players", "commands", "bans", "roles"] as const;
export type RoleFlag = (typeof ROLE_FLAGS)[number];

export function isRoleFlag(flag: unknown): flag is RoleFlag {
	return typeof flag === "string" && (ROLE_FLAGS as readonly string[]).includes(flag);
}

interface Spec {
	/**
	 * "channel" is a list of the server's voice channels, by id; "textChannel" is one
	 * text channel's id, "textChannels" a list of them. All belong to one server.
	 * "choices" is any number of the `options`, none included.
	 */
	type: "boolean" | "integer" | "number" | "enum" | "channel" | "textChannel" | "textChannels" | "choices";
	/** Means something only in one server, such as a channel: not set for every server. */
	serverOnly?: boolean;
	/** The chunk it is shown and permitted under */
	chunk: ServerChunk;
	label: string;
	description: string;
	/** The value with nothing set anywhere; undefined when there is none. */
	builtin?: boolean | number | string | readonly string[];
	/** The key of setting.json that gives the value when no level set one. */
	settingKey?: string;
	min?: number;
	max?: number;
	options?: readonly string[];
	/** The options in words, for "choices". */
	optionLabels?: Record<string, string>;
}

export const SERVER_SETTINGS: Record<ServerSettingKey, Spec> = {
	voiceCommands: {
		type: "boolean",
		chunk: "voice",
		label: "Voice commands",
		description: "Listen for the bot's name in voice channels. Only where the bot's owner allows voice commands at all.",
		builtin: false,
	},
	autoJoin: {
		type: "boolean",
		chunk: "voice",
		label: "Auto-join",
		description: "Join a voice channel when someone joins one. If the bot is in another channel, a free helper bot joins instead.",
		builtin: false,
	},
	mentionCommands: {
		type: "boolean",
		chunk: "chat",
		label: "@mention commands",
		description: "Answer members who @mention the bot. Only where the bot's owner allows mention commands at all.",
		builtin: true,
	},
	mentionByName: {
		type: "boolean",
		chunk: "chat",
		label: "Hear its name",
		description: "Also answer plain messages that name the bot without tagging it (\"Amhra, what is playing?\"), and what someone writes in the minute after the bot answers them, when it reads as meant for the bot. Needs @mention commands on.",
		builtin: true,
		settingKey: "MENTION_BY_NAME",
	},
	autoLeaveMs: {
		type: "integer",
		chunk: "voice",
		label: "Leave when idle (ms)",
		description: "Leave the voice channel after this long with nothing playing.",
		builtin: 15 * 60 * 1000,
		settingKey: "AUTO_LEAVE",
		min: 0,
		max: 24 * 60 * 60 * 1000,
	},
	autoLeaveAloneMs: {
		type: "integer",
		chunk: "voice",
		label: "Leave when alone (ms)",
		description: "Leave the voice channel after this long with nobody else in it.",
		builtin: 60 * 1000,
		settingKey: "AUTO_LEAVE_ALONE",
		min: 0,
		max: 24 * 60 * 60 * 1000,
	},
	volumeModifier: {
		type: "number",
		chunk: "playback",
		label: "Volume modifier",
		description: "What every volume is multiplied by. 1 leaves it as it is.",
		builtin: 1,
		settingKey: "VOLUME_MODIFIER",
		min: 0,
		max: 4,
	},
	normalizeVolume: {
		type: "boolean",
		chunk: "playback",
		label: "Normalize volume",
		description: "Bring every song to about the same loudness: loud ones are turned down, quiet ones up. The volume members set still applies on top.",
		builtin: false,
		settingKey: "NORMALIZE_VOLUME",
	},
	crossfadeMs: {
		type: "integer",
		chunk: "playback",
		label: "Crossfade (ms)",
		description: "Overlap between one track and the next. 0 is a hard cut.",
		builtin: 0,
		settingKey: "CROSSFADE_IN_MS",
		min: 0,
		max: 15000,
	},
	skipFadeMs: {
		type: "integer",
		chunk: "playback",
		label: "Skip fade (ms)",
		description: "Overlap when a listener skips.",
		builtin: 40,
		settingKey: "SKIP_FADE_IN_MS",
		min: 0,
		max: 5000,
	},
	autoSchedulePremieres: {
		type: "boolean",
		chunk: "playback",
		label: "Schedule premieres",
		description: "Set a premiere to cut in when it starts, instead of queueing something that cannot play yet.",
		builtin: true,
		settingKey: "AUTO_SCHEDULE_PREMIERES",
	},
	language: {
		type: "enum",
		chunk: "chat",
		label: "Language",
		description: "The language of the bot's own notices, and of answers to members whose Discord language it has no texts in. Locked, everyone is answered in it.",
		options: SERVER_LANGUAGES,
	},
	loop: {
		type: "boolean",
		chunk: "starting",
		label: "Loop",
		description: "Start with loop on. Members can still change it with /loop unless it is locked.",
		builtin: false,
	},
	autoSkip: {
		type: "boolean",
		chunk: "starting",
		label: "Auto-skip non-music",
		description: "Start with skipping non-music parts on. Members can still change it unless it is locked.",
		builtin: false,
	},
	radio: {
		type: "boolean",
		chunk: "starting",
		label: "Radio",
		description: "Start with radio on: suggest songs when the queue runs out. Members can still change it unless it is locked.",
		builtin: false,
	},
	queueLimit: {
		type: "integer",
		chunk: "moderation",
		label: "Songs per person in the queue",
		description: "How many songs one person may have waiting at once. 0 is no limit. DJs are not limited.",
		builtin: 0,
		min: 0,
		max: 500,
	},
	maxSongMinutes: {
		type: "integer",
		chunk: "moderation",
		label: "Longest song (minutes)",
		description: "Songs longer than this are not added, and are passed over if they come up. 0 is no limit.",
		builtin: 0,
		min: 0,
		max: 1440,
	},
	djOnly: {
		type: "boolean",
		chunk: "moderation",
		label: "DJ only",
		description: "Only DJs (roles given the DJ flag, and administrators) may stop, disconnect, change the volume, reorder the queue, remove others' songs, change the extra queues, schedule songs or skip at once. Others vote to skip.",
		builtin: false,
	},
	voteSkipPercent: {
		type: "integer",
		chunk: "moderation",
		label: "Vote-skip share (%)",
		description: "How many of the listeners must vote before a song is skipped. 0 skips at once. Someone listening alone always skips at once. With others listening, at least two votes are needed.",
		builtin: 50,
		min: 0,
		max: 100,
	},
	playCooldownSec: {
		type: "integer",
		chunk: "moderation",
		label: "Wait between songs (seconds)",
		description: "How long one person waits after adding a song before adding another. 0 is no wait. DJs do not wait.",
		builtin: 0,
		min: 0,
		max: 3600,
	},
	musicChannels: {
		type: "textChannels",
		chunk: "moderation",
		label: "Music channels",
		description: "Commands and @mentions only work in these text channels. None chosen, they work everywhere. Administrators are not held to it.",
		serverOnly: true,
	},
	maxVolume: {
		type: "integer",
		chunk: "moderation",
		label: "Volume cap (%)",
		description: "The highest volume anyone may set. Higher asks are turned down to it. Unset, there is no cap.",
		min: 1,
		max: 500,
	},
	modLogChannel: {
		type: "textChannel",
		chunk: "moderation",
		label: "Moderation log channel",
		description: "Where bans, blocks, refused songs, skips and AI decisions are posted. The dashboard keeps the log either way.",
		serverOnly: true,
	},
	blockAgeRestricted: {
		type: "boolean",
		chunk: "moderation",
		label: "Skip age-restricted songs",
		description: "Pass over songs YouTube marks as age-restricted.",
		builtin: false,
	},
	alwaysOn: {
		type: "boolean",
		chunk: "voice",
		label: "24/7 mode",
		description: "Stay in voice and keep the radio playing when nobody queues anything. The leave timers stop applying in the 24/7 channels. Members can still turn the radio off with /radio.",
		builtin: false,
	},
	alwaysOnChannel: {
		type: "channel",
		chunk: "voice",
		label: "24/7 channels",
		description: "The voice channels 24/7 mode stays in, one bot in each: up to the helper bots in this server plus the main bot. The bots go back to them after a restart. Unset, the main bot stays wherever it is.",
	},
	alwaysOnReturn: {
		type: "choices",
		chunk: "voice",
		label: "Auto reconnect",
		description: "When a bot goes back to its 24/7 channel by itself. It always does after a restart. If it keeps losing its place, it waits longer each time, up to 5 minutes. A main bot that was moved plays members' songs to the end first.",
		options: RETURN_CAUSES,
		optionLabels: {
			connection: "It lost its connection",
			session: "The main bot was used in another channel and is done there",
			disconnect: "Someone disconnected it in Discord",
			move: "Someone moved it to another channel",
			leave: "Someone used /disconnect or the dashboard's disconnect button",
		} satisfies Record<ReturnCause, string>,
		builtin: ["connection", "session"],
	},
};

export const SERVER_SETTING_KEYS = Object.keys(SERVER_SETTINGS) as ServerSettingKey[];

export function isServerSettingKey(key: string): key is ServerSettingKey {
	return Object.hasOwn(SERVER_SETTINGS, key);
}

/** A level's stored choices: its values and what a web admin locked there. */
export type StoredLevel = ServerValues & {
	locked?: string[];
	/** Role id to the flags its members hold in this server */
	roles?: Record<string, RoleFlag[]>;
};

/**
 * The value under every level: setting.json's, where the setting has a key
 * there, or the built-in one. Undefined only for a setting with neither.
 */
export function baseValue(key: ServerSettingKey, setting: Record<string, unknown> = {}) {
	const spec = SERVER_SETTINGS[key];
	const fromSetting = spec.settingKey ? setting[spec.settingKey] : undefined;
	return (fromSetting ?? spec.builtin) as ServerValues[typeof key];
}

/**
 * What one level chose for a setting, in the shape it has now: a 24/7 channel
 * from before there could be several is a list of one.
 */
export function storedValue<K extends ServerSettingKey>(key: K, level: StoredLevel): ServerValues[K] {
	const value: unknown = level[key];
	if (SERVER_SETTINGS[key].type === "channel" && typeof value === "string") return [value] as ServerValues[K];
	return value as ServerValues[K];
}

/** Whether a web admin locked `key`, for every server or for this one. */
export function isLocked(key: ServerSettingKey, global: StoredLevel, server: StoredLevel = {}) {
	return !!global.locked?.includes(key) || !!server.locked?.includes(key);
}

/**
 * The value a server runs with. A global lock means the global value, whatever
 * the server chose before the lock went on.
 */
export function resolveServerValue<K extends ServerSettingKey>(
	key: K,
	global: StoredLevel,
	server: StoredLevel,
	setting: Record<string, unknown> = {},
): ServerValues[K] {
	const fallback = (storedValue(key, global) ?? baseValue(key, setting)) as ServerValues[K];
	if (global.locked?.includes(key)) return fallback;
	return (storedValue(key, server) ?? fallback) as ServerValues[K];
}

/**
 * Who is asking.
 *   webAdmin  the dashboard account may change every server's settings
 *   admin     has Discord's Administrator permission in the server
 *   flags     what their roles in the server were given
 * A web admin outranks the other two, and an admin holds every flag.
 */
export interface ServerActor {
	webAdmin: boolean;
	admin: boolean;
	flags: ReadonlySet<RoleFlag>;
}

export const NO_FLAGS: ReadonlySet<RoleFlag> = new Set();

/**
 * Whether they may change anything at all in the server. The DJ and players
 * flags do not count: they are for the player, and are often given widely.
 */
export function managesServer(actor: ServerActor) {
	return actor.webAdmin || actor.admin || [...actor.flags].some((flag) => flag !== "dj" && flag !== "players");
}

/** Whether they may change the settings of a chunk, locks aside. */
export function holdsChunk(actor: ServerActor, chunk: ServerChunk) {
	return actor.webAdmin || actor.admin || actor.flags.has(chunk);
}

/**
 * Whether they count as a DJ: skip, stop and set the volume when the server
 * keeps those to DJs, and skip the queue limit and the wait between songs.
 * Those who may change the server's moderation are DJs too.
 */
export function isDj(actor: ServerActor) {
	return actor.webAdmin || actor.admin || actor.flags.has("dj") || actor.flags.has("moderation");
}

/** Whether they may open every player of the server on the dashboard, not only the one in their voice channel. */
export function opensAnyPlayer(actor: ServerActor) {
	return isDj(actor) || actor.flags.has("players");
}

/** Whether they may change which roles hold which flags. */
export function managesRoles(actor: ServerActor) {
	return actor.webAdmin || actor.admin || actor.flags.has("roles");
}

/**
 * Whether they may change one setting of a server: they hold its chunk, and
 * no web admin locked it. A web admin is the one the locks do not bind.
 */
export function mayChange(
	actor: ServerActor,
	key: ServerSettingKey,
	global: StoredLevel,
	server: StoredLevel = {},
) {
	if (actor.webAdmin) return true;
	return holdsChunk(actor, SERVER_SETTINGS[key].chunk) && !isLocked(key, global, server);
}

/** Reads one value of a patch; undefined when it is not one the setting takes. */
export function parseServerValue(key: ServerSettingKey, value: unknown) {
	const spec = SERVER_SETTINGS[key];
	if (spec.type === "boolean") return typeof value === "boolean" ? value : undefined;
	if (spec.type === "textChannel") return typeof value === "string" && SNOWFLAKE.test(value) ? value : undefined;
	if (spec.type === "textChannels" || spec.type === "channel") {
		// A dashboard from before there could be several 24/7 channels sends one id
		if (spec.type === "channel" && typeof value === "string") value = [value];
		if (!Array.isArray(value) || value.length > MAX_CHANNELS) return undefined;
		if (!value.every((id) => typeof id === "string" && SNOWFLAKE.test(id))) return undefined;
		return [...new Set(value as string[])];
	}
	if (spec.type === "choices") {
		if (!Array.isArray(value) || !value.every((choice) => spec.options?.includes(choice))) return undefined;
		return spec.options?.filter((option) => (value as string[]).includes(option));
	}
	if (spec.type === "enum") {
		return typeof value === "string" && spec.options?.includes(value) ? value : undefined;
	}
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	if (spec.type === "integer" && !Number.isInteger(value)) return undefined;
	if (spec.min !== undefined && value < spec.min) return undefined;
	if (spec.max !== undefined && value > spec.max) return undefined;
	return value;
}

export interface ServerPatch {
	/** Settings to choose a value for */
	values?: Record<string, unknown>;
	/** Settings to stop choosing, so the level above decides again */
	unset?: readonly string[];
	/** The whole new table of roles and their flags */
	roles?: Record<string, unknown>;
	/**
	 * Only the roles that changed, each with its whole new list of flags (an
	 * empty list takes the role out). The rest of the stored table is kept, so
	 * two people editing different roles do not undo each other.
	 */
	rolePatch?: Record<string, unknown>;
	/** The whole new list of locked settings */
	locked?: readonly string[];
}

/** A Discord id: digits only. Keeps anything else out of the stored lists. */
const SNOWFLAKE = /^\d{5,25}$/;

/** The most channels one setting may list. */
export const MAX_CHANNELS = 25;

/**
 * Why a list of 24/7 channels may not replace `before`, if anything. New ones
 * must be ones this person may pick, and there can be as many as the server
 * has bots. Those already chosen may stay, so a list with a hidden or deleted
 * one, or from before a helper left, can still be edited.
 */
export function refuseChannels(
	chosen: string[],
	before: string[],
	limit: number,
	mayPick: (channelId: string) => boolean,
): "unknown" | "tooMany" | null {
	if (chosen.some((id) => !before.includes(id) && !mayPick(id))) return "unknown";
	return chosen.length > limit && chosen.length > before.length ? "tooMany" : null;
}

/**
 * The next stored level after `patch`, or why it may not be made.
 *
 * `scope` is "global" for the every-server level, which only a web admin
 * reaches and which has no roles. `global` is the every-server level as
 * stored, for its locks; for scope "global" it is `current` itself.
 */
export function applyServerPatch(
	current: StoredLevel,
	patch: ServerPatch,
	actor: ServerActor,
	scope: "global" | "server",
	global: StoredLevel,
): { next: StoredLevel } | { error: string; status: 400 | 403 } {
	if (scope === "global" && !actor.webAdmin) {
		return { error: "Only a web admin changes the settings for every server", status: 403 };
	}
	const next: StoredLevel = { ...current };
	const values = patch.values ?? {};
	const unset = patch.unset ?? [];

	for (const key of [...Object.keys(values), ...unset]) {
		if (!isServerSettingKey(key)) return { error: `${key} is not a server setting`, status: 400 };
		// Channels are one server's own: no id means the same channel in two servers
		if (scope === "global" && (SERVER_SETTINGS[key].serverOnly || SERVER_SETTINGS[key].type === "channel") && key in values) {
			return { error: `${key} is set one server at a time`, status: 400 };
		}
		if (actor.webAdmin) continue;
		if (!holdsChunk(actor, SERVER_SETTINGS[key].chunk)) {
			return { error: `${key} is in a chunk you may not change`, status: 403 };
		}
		if (isLocked(key, global, current)) {
			return { error: `${key} is locked by a web admin`, status: 403 };
		}
	}
	for (const key of unset) {
		if (key in values) return { error: `${key} is both set and unset`, status: 400 };
		delete next[key as ServerSettingKey];
	}
	for (const [key, raw] of Object.entries(values)) {
		const value = parseServerValue(key as ServerSettingKey, raw);
		if (value === undefined) return { error: `${key} has a value it cannot take`, status: 400 };
		// One 24/7 channel is stored as a plain id, as before there could be
		// several, so a release from then still keeps it after a rollback
		const single = SERVER_SETTINGS[key as ServerSettingKey].type === "channel" && Array.isArray(value) && value.length === 1;
		(next as Record<string, unknown>)[key] = single ? value[0] : value;
	}

	if (patch.roles !== undefined || patch.rolePatch !== undefined) {
		if (scope === "global") return { error: "Roles belong to one server", status: 400 };
		if (!managesRoles(actor)) {
			return { error: "You may not change which roles manage this server", status: 403 };
		}
		if (patch.roles !== undefined && patch.rolePatch !== undefined) {
			return { error: "Send roles or rolePatch, not both", status: 400 };
		}
		const { rolePatch } = patch;
		if (
			rolePatch !== undefined &&
			(typeof rolePatch !== "object" || rolePatch === null || Array.isArray(rolePatch))
		) {
			return { error: "rolePatch must map role ids to lists of flags", status: 400 };
		}
		const roles = parseRoles(
			rolePatch !== undefined ? { ...(current.roles ?? {}), ...rolePatch } : patch.roles,
		);
		if (!roles) {
			return { error: `roles must map up to ${MAX_ROLES} role ids to lists of flags`, status: 400 };
		}
		// Someone managing roles through a flag gives or takes only flags they hold
		if (!actor.webAdmin && !actor.admin) {
			const before = current.roles ?? {};
			for (const id of new Set([...Object.keys(before), ...Object.keys(roles)])) {
				const was = new Set(before[id] ?? []);
				const now = new Set(roles[id] ?? []);
				for (const flag of ROLE_FLAGS) {
					if (was.has(flag) !== now.has(flag) && !actor.flags.has(flag)) {
						return { error: `You may not give or take ${flag}`, status: 403 };
					}
				}
			}
		}
		if (Object.keys(roles).length) next.roles = roles;
		else delete next.roles;
	}

	if (patch.locked !== undefined) {
		if (!actor.webAdmin) return { error: "Only a web admin locks settings", status: 403 };
		if (!patch.locked.every(isServerSettingKey)) {
			return { error: "locked must be a list of server settings", status: 400 };
		}
		const locked = [...new Set(patch.locked)];
		if (locked.length) next.locked = locked;
		else delete next.locked;
	}
	return { next };
}

export const MAX_ROLES = 25;

/** Reads a table of roles and flags; null when it is not one. A role with no flags is left out. */
export function parseRoles(raw: unknown): Record<string, RoleFlag[]> | null {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
	const roles: Record<string, RoleFlag[]> = {};
	for (const [id, flags] of Object.entries(raw)) {
		if (!SNOWFLAKE.test(id) || !Array.isArray(flags) || !flags.every(isRoleFlag)) return null;
		// Kept in the order the flags are declared, so a save is stable.
		const held = ROLE_FLAGS.filter((flag) => flags.includes(flag));
		if (held.length) roles[id] = held;
	}
	return Object.keys(roles).length > MAX_ROLES ? null : roles;
}

/** The flags someone's roles add up to in a server. */
export function flagsFor(
	memberRoles: Iterable<string>,
	roles: Record<string, RoleFlag[]> = {},
): Set<RoleFlag> {
	const flags = new Set<RoleFlag>();
	for (const role of memberRoles) for (const flag of roles[role] ?? []) flags.add(flag);
	return flags;
}
