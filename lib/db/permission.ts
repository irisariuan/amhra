/**
 * What an account may do, as bits of `Account.permission`.
 *
 * `Admin` is the whole of web admin, and holds every flag after it. The flags
 * after it are the pieces, for someone trusted with one part of the bot and
 * not the rest. Accounts made before the pieces existed have `Admin` or
 * nothing, and keep exactly what they had: no stored value changes meaning.
 */
export const Permission = {
	User: 1 << 0,
	Admin: 1 << 1,
	HasSettings: 1 << 2,
	/** Change the bot's own configuration (setting.json) */
	GlobalSettings: 1 << 3,
	/** Change any server's settings and the ones for every server, and set locks */
	Servers: 1 << 4,
	/** Read the bot's logs */
	Logs: 1 << 5,
	/** Restart, update and schedule maintenance, and see the pipeline */
	Operate: 1 << 6,
	/** Give and take these flags on other accounts */
	ManageAdmins: 1 << 7,
	/** Change how the bot and its helpers look in Discord: status, activity, name, avatar */
	BotProfile: 1 << 8,
	/** Let servers use AI song review, and set the rules every server's review follows */
	AiReview: 1 << 9,
	/** Read and answer everyone's help tickets */
	Tickets: 1 << 10,
} as const;

/** The pieces of web admin, which `Admin` holds all of. */
export const ADMIN_FLAGS = {
	globalSettings: Permission.GlobalSettings,
	servers: Permission.Servers,
	logs: Permission.Logs,
	operate: Permission.Operate,
	manageAdmins: Permission.ManageAdmins,
	botProfile: Permission.BotProfile,
	aiReview: Permission.AiReview,
	tickets: Permission.Tickets,
} as const;
export type AdminFlag = keyof typeof ADMIN_FLAGS;

const ALL_ADMIN_FLAGS = Object.values(ADMIN_FLAGS).reduce((all, bit) => all | bit, 0);

/** A stored permission with what it implies filled in: `Admin` means every piece. */
export function effectivePermission(permission: number): number {
	return permission & Permission.Admin ? permission | ALL_ADMIN_FLAGS : permission;
}

export function hasPermission(account: { permission: number }, permission: number): boolean {
	return (effectivePermission(account.permission) & permission) === permission;
}

/** Whether an account holds any piece of web admin. */
export function hasAnyAdminFlag(account: { permission: number }): boolean {
	return (effectivePermission(account.permission) & (Permission.Admin | ALL_ADMIN_FLAGS)) !== 0;
}

/** The pieces of web admin an account holds, by name. */
export function adminFlagsOf(permission: number): AdminFlag[] {
	const effective = effectivePermission(permission);
	return (Object.keys(ADMIN_FLAGS) as AdminFlag[]).filter(
		(flag) => (effective & ADMIN_FLAGS[flag]) !== 0,
	);
}

/**
 * The permission to store for a chosen set of pieces, keeping the bits that
 * are not web admin's (User, HasSettings). Every piece is stored as `Admin`,
 * so a full web admin reads the same whichever way they were made.
 */
export function withAdminFlags(permission: number, flags: readonly AdminFlag[]): number {
	const rest = permission & ~(Permission.Admin | ALL_ADMIN_FLAGS);
	const bits = flags.reduce((all, flag) => all | ADMIN_FLAGS[flag], 0);
	return bits === ALL_ADMIN_FLAGS ? rest | Permission.Admin : rest | bits;
}
