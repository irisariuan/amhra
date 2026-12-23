import type { ServerActor } from "./serverSettingPlan";

/**
 * Which commands someone may use. Every command is allowed until somebody
 * with the right to turns it off: for everyone in a server, or for a role. A
 * web admin can also turn commands off for everyone in every server. One
 * person is kept from commands by a block naming them (lib/memberBlock.ts),
 * which takes the same lists and can end by itself.
 *
 * This file only decides. lib/commandOff.ts keeps the choices, and
 * lib/moderation.ts asks before a command runs.
 */

/**
 * The commands in groups, so that a whole group can be turned off at once.
 * Every slash command is in one group or in {@link ALWAYS_ALLOWED}
 * (test/commandOff.test.ts checks it). A right-click command goes by the slash
 * command of the same name.
 */
export const COMMAND_GROUPS = {
	adding: ["play", "mix", "schedule", "radio"],
	playback: [
		"pause",
		"resume",
		"skip",
		"stop",
		"relocate",
		"speed",
		"volume",
		"loop",
		"skipnonmusic",
		"autoskipnonmusic",
	],
	queue: ["queue", "remove", "nowplaying", "lyrics"],
	channel: ["join", "disconnect", "forcereset", "addbots"],
	personal: ["dashboard", "transcript", "voicefeedback", "voicelanguage"],
} as const satisfies Record<string, readonly string[]>;
export type CommandGroup = keyof typeof COMMAND_GROUPS;
export const COMMAND_GROUP_KEYS = Object.keys(COMMAND_GROUPS) as CommandGroup[];

/** Commands nobody can be kept from: their own data, and what version runs. */
export const ALWAYS_ALLOWED: ReadonlySet<string> = new Set(["privacy", "version"]);

/** How a whole group is written in a list of what is off, beside plain command names. */
export const groupKey = (group: CommandGroup) => `group:${group}`;

const GROUP_OF = new Map<string, CommandGroup>(
	COMMAND_GROUP_KEYS.flatMap((group) => COMMAND_GROUPS[group].map((command) => [command, group] as const)),
);
/** Every key there is, each group before its commands, for a stable order. */
const KEYS = COMMAND_GROUP_KEYS.flatMap((group) => [groupKey(group), ...COMMAND_GROUPS[group]]);

/** What one level (a server, or "*" for every server) has turned off, as stored. */
export interface OffLevel {
	everyone?: string[];
	/** By role id. Only in a server. */
	roles?: Record<string, string[]>;
}

export const MAX_OFF_ROLES = 100;

/**
 * Reads a list of what to turn off; null when it is not one. A command whose
 * group is in the list as well is left out: the group covers it.
 */
export function parseOff(raw: unknown): string[] | null {
	if (!Array.isArray(raw) || !raw.every((key) => typeof key === "string" && KEYS.includes(key))) return null;
	return KEYS.filter((key) => {
		const group = GROUP_OF.get(key);
		return raw.includes(key) && !(group && raw.includes(groupKey(group)));
	});
}

/** The commands a list turns off, its groups written out. */
export function commandsIn(off: readonly string[]): string[] {
	return COMMAND_GROUP_KEYS.flatMap((group) =>
		COMMAND_GROUPS[group].filter((command) => off.includes(command) || off.includes(groupKey(group))),
	);
}

/** Whether a list turns a command off, by its name or its group's. */
export function turnsOff(off: readonly string[] | undefined, command: string) {
	const group = GROUP_OF.get(command);
	return !!off && (off.includes(command) || (!!group && off.includes(groupKey(group))));
}

/** Someone a command is asked about. */
export interface OffPerson {
	roles: Iterable<string>;
	/** They may turn commands off in the server themselves */
	exempt: boolean;
	/** What blocks of theirs name, in the server and in every server */
	blocks?: { server?: readonly string[]; global?: readonly string[] };
}

/** Whether someone may turn commands off for others in a server. */
export function mayTurnOff(actor: ServerActor) {
	return actor.webAdmin || actor.admin || actor.flags.has("commands");
}

/**
 * Where a command is turned off for someone, or null when they may use it.
 * Any one list naming it is enough: for everyone, for one of their roles, or
 * in a block of theirs (`blocks`, the lists of those still running). What a server turned off does not hold
 * those who may turn commands off there (`exempt`): they could turn it back
 * on. What a web admin turned off everywhere holds everyone.
 */
export function offFor(
	command: string,
	levels: { server: OffLevel; global: OffLevel },
	who: OffPerson,
): "server" | "global" | null {
	const name = command.toLowerCase();
	if (ALWAYS_ALLOWED.has(name)) return null;
	if (turnsOff(levels.global.everyone, name) || turnsOff(who.blocks?.global, name)) return "global";
	if (who.exempt) return null;
	if (turnsOff(levels.server.everyone, name) || turnsOff(who.blocks?.server, name)) return "server";
	for (const role of who.roles) if (turnsOff(levels.server.roles?.[role], name)) return "server";
	return null;
}

/** Whom a change is for. */
export type OffTarget = { kind: "everyone" } | { kind: "role"; id: string };

const SNOWFLAKE = /^\d{5,25}$/;

export function parseTarget(raw: unknown): OffTarget | null {
	if (typeof raw !== "object" || raw === null) return null;
	const { kind, id } = raw as { kind?: unknown; id?: unknown };
	if (kind === "everyone") return { kind };
	if (kind === "role" && typeof id === "string" && SNOWFLAKE.test(id)) return { kind, id };
	return null;
}

/** What a level has turned off for a target. */
export function offOf(level: OffLevel, target: OffTarget): string[] {
	if (target.kind === "everyone") return level.everyone ?? [];
	return level.roles?.[target.id] ?? [];
}

/** The level with a target's whole list replaced; an empty one takes the target out. Null when there is no room. */
export function withOff(level: OffLevel, target: OffTarget, off: string[]): OffLevel | null {
	const next: OffLevel = { ...level };
	if (target.kind === "everyone") {
		if (off.length) next.everyone = off;
		else delete next.everyone;
		return next;
	}
	const { [target.id]: _before, ...roles } = level.roles ?? {};
	if (off.length) roles[target.id] = off;
	if (off.length && Object.keys(roles).length > MAX_OFF_ROLES) return null;
	if (Object.keys(roles).length) next.roles = roles;
	else delete next.roles;
	return next;
}
