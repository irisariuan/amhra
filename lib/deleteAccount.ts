import { prisma } from "./db/core";
import { hasPermission, Permission } from "./db/permission";
import { logger } from "./log/logger";
import { type Forgotten, forgetPerson } from "./privacy";
import { deleteTicketsOf } from "./tickets";

const log = logger("data");

/** The parts of the database deleting an account touches (tests pass a fake). */
export type AccountDb = Pick<typeof prisma, "discordIdentity" | "account">;

/**
 * What `deleteAccount` did:
 * - `lastAdmin`: nothing was deleted, because their dashboard account is the
 *   only one that can manage admins;
 * - otherwise the bot's data went, and `dashboardAccount` says whether a
 *   linked dashboard account went too (`false`: there was none), or
 *   `"failed"` when the database could not be read or the delete failed.
 */
export type DeleteAccountResult =
	| { lastAdmin: true }
	| (Forgotten & { lastAdmin?: false; dashboardAccount: boolean | "failed" });

/**
 * Delete someone from Amhra: everything the bot keeps about them, their
 * settings, and the dashboard account linked to their Discord, with its
 * passkeys, sign-ins and help tickets. Refuses when that account is the last one able to
 * manage admins, so the dashboard is never left without one.
 */
export async function deleteAccount(discordId: string, db: AccountDb = prisma): Promise<DeleteAccountResult> {
	let identity: { accountId: string } | null;
	try {
		identity = await db.discordIdentity.findUnique({ where: { discordId } });
		if (identity) {
			const account = await db.account.findUnique({ where: { id: identity.accountId } });
			if (account && hasPermission(account, Permission.ManageAdmins)) {
				const others = await db.account.findMany({
					where: { type: "web", id: { not: account.id } },
					select: { permission: true },
				});
				if (!others.some((other) => hasPermission(other, Permission.ManageAdmins))) {
					return { lastAdmin: true };
				}
			}
		}
	} catch (error) {
		log.error(`Could not look up the dashboard account of ${discordId} to delete it`, { error });
		return { ...forgetPerson(discordId), dashboardAccount: "failed" };
	}
	const deleted = forgetPerson(discordId);
	if (!identity) return { ...deleted, dashboardAccount: false };
	try {
		// Deleting the account takes its passkeys, sessions, settings and the link with it
		await db.account.delete({ where: { id: identity.accountId } });
		// Help tickets live in a file, not the database, so they go by hand
		deleteTicketsOf(identity.accountId);
		return { ...deleted, dashboardAccount: true };
	} catch (error) {
		log.error(`Could not delete dashboard account ${identity.accountId} of ${discordId}`, { error });
		return { ...deleted, dashboardAccount: "failed" };
	}
}
