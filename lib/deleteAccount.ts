import { prisma } from "./db/core";
import { type Forgotten, forgetPerson } from "./privacy";

/**
 * Delete someone from Amhra: everything the bot keeps about them, their
 * settings, and the dashboard account linked to their Discord, with its
 * passkeys and sign-ins. Returns what went.
 */
export async function deleteAccount(discordId: string): Promise<Forgotten & { dashboardAccount: boolean }> {
	const deleted = forgetPerson(discordId);
	const identity = await prisma.discordIdentity.findUnique({ where: { discordId } }).catch(() => null);
	// Deleting the account takes its passkeys, sessions, settings and the link with it
	const dashboardAccount = identity
		? await prisma.account
				.delete({ where: { id: identity.accountId } })
				.then(() => true)
				.catch(() => false)
		: false;
	return { ...deleted, dashboardAccount };
}
