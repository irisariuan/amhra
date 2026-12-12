/**
 * Account permission bits. Kept free of database imports so pure code (and its
 * tests) can check permissions without opening a connection.
 */
export const Permission = {
	User: 1 << 0,
	Admin: 1 << 1,
	HasSettings: 1 << 2,
} as const;

export function hasPermission(
	account: { permission: number },
	permission: number,
): boolean {
	return (account.permission & permission) === permission;
}
