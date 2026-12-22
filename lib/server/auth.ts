import type { Account } from "@prisma/client";
import { type NextFunction, type Request, type Response } from "express";
import type { CustomClient } from "../custom";
import { getAnonymousAccount, hasAnyAdminFlag, hasPermission } from "../db/account";
import { getLinkedUserGuilds } from "../auth/discord";
import { validateSession } from "../db/session";
import { Permission } from "../db/account";
import { logger } from "../log/logger";

const log = logger("dashboard");

// Credential schemes carried in the Authorization header, set by the Next.js
// proxy from the session cookie, or by the visitor link for anonymous accounts.
//   Session <token>  -> web account
//   Anon <token>     -> anonymous account (Discord /dashboard link)
export function parseAuthScheme(
	header: string | undefined,
): { scheme: "session" | "anon"; token: string } | null {
	if (!header) return null;
	if (header.startsWith("Session ")) {
		return { scheme: "session", token: header.slice(8) };
	}
	if (header.startsWith("Anon ")) {
		return { scheme: "anon", token: header.slice(5) };
	}
	return null;
}

/** Resolves the account behind a request, or null if unauthenticated. */
export async function authenticate(req: Request): Promise<Account | null> {
	const parsed = parseAuthScheme(req.headers.authorization);
	if (!parsed) return null;
	if (parsed.scheme === "session") {
		return (await validateSession(parsed.token))?.account ?? null;
	}
	return getAnonymousAccount(parsed.token);
}

/**
 * Express middleware enforcing a minimum permission. The resolved account is
 * stored on `res.locals.account` for handlers. Anonymous accounts are accepted
 * only when `visitorAllowed` and the required permission is at most `User`.
 */
export function auth(permission: number = Permission.User, visitorAllowed = true) {
	return async (req: Request, res: Response, next: NextFunction) => {
		const account = await authenticate(req);
		if (!account) {
			log.debug(`${req.method} ${req.path} refused: not signed in (IP ${req.ip})`);
			return res.sendStatus(401);
		}
		if (account.type === "anonymous") {
			if (!visitorAllowed || (permission & ~Permission.User) !== 0) {
				log.debug(`${req.method} ${req.path} refused: needs a full account (IP ${req.ip})`);
				return res.sendStatus(403);
			}
		} else if (!hasPermission(account, permission)) {
			log.warn(`${req.method} ${req.path} refused: account ${account.id} has permission ${account.permission}, needs ${permission}`);
			return res.sendStatus(403);
		}
		res.locals.account = account;
		next();
	};
}

/**
 * Middleware for what every kind of web admin may see, whichever pieces they
 * hold: the Overview's status. Web accounts only.
 */
export function authAnyAdmin() {
	return async (req: Request, res: Response, next: NextFunction) => {
		const account = await authenticate(req);
		if (!account) return res.sendStatus(401);
		if (account.type !== "web" || !hasAnyAdminFlag(account)) return res.sendStatus(403);
		res.locals.account = account;
		next();
	};
}

export function getRequestAccount(res: Response): Account | null {
	return (res.locals.account as Account | undefined) ?? null;
}

export function basicCheckBuilder(checklist: string[]) {
	return (req: Request, res: Response, next: NextFunction) => {
		for (const key of checklist) {
			if (!(key in (req.body ?? []))) {
				log.warn(`${req.method} ${req.path} refused: no "${key}" in the request`);
				return res.sendStatus(400);
			}
		}
		next();
	};
}

/**
 * Whether an account may control a specific guild's player:
 *   - admins: any guild
 *   - anonymous accounts: guilds in their scope
 *   - Discord-linked web accounts: guilds they are a member of
 */
export async function accountCanAccessGuild(
	client: CustomClient,
	account: Account,
	guildId: string,
): Promise<boolean> {
	if (hasPermission(account, Permission.Admin)) return true;
	if (account.type === "anonymous") {
		return account.guildScope.includes(guildId);
	}
	const guildFound = await client.guilds.fetch(guildId).catch(() => null);
	if (!guildFound) return false;
	const userGuilds = await getLinkedUserGuilds(account.id);
	return !!userGuilds?.some(g => g.id === guildId);
}

/** Middleware form of {@link accountCanAccessGuild}, keyed on `req.body.guildId`. */
export function checkGuildMiddleware(client: CustomClient) {
	return async (req: Request, res: Response, next: NextFunction) => {
		const account = getRequestAccount(res);
		if (!account || !req.body?.guildId) return res.sendStatus(401);
		try {
			if (await accountCanAccessGuild(client, account, req.body.guildId)) {
				return next();
			}
			log.debug(`${req.method} ${req.path} refused: account ${account.id} is not in that server`, { guild: String(req.body.guildId) });
			return res.sendStatus(403);
		} catch (err) {
			log.error("Could not check who may use a server's player", { error: err });
			return res.sendStatus(500);
		}
	};
}
