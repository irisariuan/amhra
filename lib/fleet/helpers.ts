import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { logger } from "../log/logger";
import { secret } from "../secrets";
import { helperPresence } from "../botProfile";
import type { BotConfig } from "../../rust/amhra-fleet/bindings/fleet";

const log = logger("helpers");

/**
 * The helper bots' tokens, kept in the database and encrypted there.
 *
 * A bot token is a bearer credential: whoever holds it is the bot. So the
 * database holds it only under AES-256-GCM, with a key from HELPER_TOKEN_KEY
 * in .env, and nothing here ever sends a token back out: the dashboard sees a
 * helper's name and state, never its token.
 */

const VERSION = "v1";

/** The 32-byte key, from any length of secret. Null when it is not set. */
function key(): Buffer | null {
	const raw = secret("HELPER_TOKEN_KEY");
	return raw ? createHash("sha256").update(raw, "utf8").digest() : null;
}

export class MissingHelperKey extends Error {
	constructor() {
		super("HELPER_TOKEN_KEY is not set. Add a long random string to .env to store helper tokens.");
	}
}

/** Encrypt a token for storage. Throws {@link MissingHelperKey} without a key. */
export function sealToken(token: string, with_: Buffer | null = key()): string {
	if (!with_) throw new MissingHelperKey();
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", with_, iv);
	const data = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
	const tag = cipher.getAuthTag();
	return [VERSION, iv.toString("base64"), tag.toString("base64"), data.toString("base64")].join(":");
}

/** Decrypt a stored token, or null when it cannot be (wrong key, damaged). */
export function openToken(sealed: string, with_: Buffer | null = key()): string | null {
	if (!with_) return null;
	const [version, iv, tag, data] = sealed.split(":");
	if (version !== VERSION || !iv || !tag || !data) return null;
	try {
		const decipher = createDecipheriv("aes-256-gcm", with_, Buffer.from(iv, "base64"), { authTagLength: 16 });
		decipher.setAuthTag(Buffer.from(tag, "base64"));
		return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
	} catch {
		return null;
	}
}

/**
 * Whether a string looks like a Discord bot token: three dot-separated parts,
 * the first being the bot's id in base64. Catches a pasted client secret or
 * application id before it is stored, not a revoked token.
 */
export function looksLikeBotToken(token: string): boolean {
	const parts = token.trim().split(".");
	if (parts.length !== 3 || parts.some((part) => !/^[\w-]+$/.test(part))) return false;
	try {
		return /^\d{15,25}$/.test(Buffer.from(parts[0], "base64").toString("utf8"));
	} catch {
		return false;
	}
}

/** The bot user id a token belongs to, read from its first part. */
export function tokenUserId(token: string): string | null {
	const first = token.trim().split(".")[0];
	if (!first) return null;
	const id = Buffer.from(first, "base64").toString("utf8");
	return /^\d{15,25}$/.test(id) ? id : null;
}

/** One helper as stored, without its token. */
export interface HelperRecord {
	id: string;
	label: string | null;
	position: number;
	enabled: boolean;
	createdAt: Date;
}

/** The database calls, behind a lazy import so tests never open a connection. */
async function db() {
	return (await import("../db/core.js")).prisma;
}

export async function listHelpers(): Promise<HelperRecord[]> {
	const prisma = await db();
	const rows = await prisma.helperBot.findMany({ orderBy: [{ position: "asc" }, { createdAt: "asc" }] });
	return rows.map(({ token: _token, ...rest }) => rest);
}

/** Every enabled helper with its token opened, for the fleet. */
export async function helperConfigs(): Promise<BotConfig[]> {
	const prisma = await db();
	const rows = await prisma.helperBot.findMany({
		where: { enabled: true },
		orderBy: [{ position: "asc" }, { createdAt: "asc" }],
	});
	const k = key();
	const configs: BotConfig[] = [];
	for (const row of rows) {
		const token = openToken(row.token, k);
		if (!token) {
			log.warn(`Helper ${row.id}'s token cannot be read with this HELPER_TOKEN_KEY; it stays offline`);
			continue;
		}
		const presence = helperPresence(row.id);
		configs.push(presence ? { id: row.id, token, presence } : { id: row.id, token });
	}
	return configs;
}

/** One helper's token, opened, to change its profile with. Null when unknown or unreadable. */
export async function helperToken(id: string): Promise<string | null> {
	const prisma = await db();
	const row = await prisma.helperBot.findUnique({ where: { id }, select: { token: true } });
	return row ? openToken(row.token) : null;
}

export async function addHelper(token: string, label: string | null): Promise<HelperRecord> {
	const prisma = await db();
	const sealed = sealToken(token.trim());
	const last = await prisma.helperBot.findFirst({ orderBy: { position: "desc" } });
	const { token: _token, ...row } = await prisma.helperBot.create({
		data: { token: sealed, label, position: (last?.position ?? -1) + 1 },
	});
	return row;
}

export async function removeHelper(id: string): Promise<boolean> {
	const prisma = await db();
	const { count } = await prisma.helperBot.deleteMany({ where: { id } });
	return count > 0;
}

export async function setHelperEnabled(id: string, enabled: boolean): Promise<boolean> {
	const prisma = await db();
	const { count } = await prisma.helperBot.updateMany({ where: { id }, data: { enabled } });
	return count > 0;
}

/** Whether a helper with this bot user id is already stored. */
export async function hasHelperFor(userId: string): Promise<boolean> {
	const prisma = await db();
	const k = key();
	const rows = await prisma.helperBot.findMany({ select: { token: true } });
	return rows.some((row) => {
		const token = openToken(row.token, k);
		return token ? tokenUserId(token) === userId : false;
	});
}
