import { logger } from "./log/logger";
import { settingStore } from "./settingStore";

const log = logger("data");

/**
 * Who each `/dashboard` link was made for: the Discord id of the member who
 * ran the command, by the link's anonymous account. The server's moderation
 * (blocks, the queue limit, the wait between songs) holds whoever uses the
 * link to that member's rules. A file, like the blocks, so the player never
 * waits on the database; entries go once their link has expired.
 */
const store = settingStore<{ discordId: string; expiresAt: number }>(`${process.cwd()}/data/dashboardLinks.json`);

/** Point the store at another file, for tests. */
export const useDashboardLinkFile = store.use;

/** Note whom a link's account was made for, dropping links that have expired. */
export function noteLinkOwner(accountId: string, discordId: string, expiresAt: Date | number | null, now = Date.now()) {
	const until = expiresAt === null ? now + 6 * 60 * 60 * 1000 : new Date(expiresAt).getTime();
	try {
		for (const [id, entry] of Object.entries(store.all())) {
			if ((entry.expiresAt ?? 0) <= now) store.replace(id, {});
		}
		store.replace(accountId, { discordId, expiresAt: until });
	} catch (error) {
		// The link still works; held to the strictest rules, as one made for nobody known
		log.warn("Could not note whom a dashboard link is for", { error });
	}
}

/** The Discord id a link's account was made for; null when unknown or expired. */
export function linkOwner(accountId: string, now = Date.now()): string | null {
	const entry = store.get(accountId);
	return entry.discordId && (entry.expiresAt ?? 0) > now ? entry.discordId : null;
}
