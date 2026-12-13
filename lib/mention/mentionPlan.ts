import { PermissionFlagsBits, type PermissionsBitField } from "discord.js";

/**
 * The parts of reading a chat message that mentions the bot that need no
 * Discord connection: what the request is, which language it looks to be in,
 * whether the member may ask now, and whether they may use the command.
 *
 * None of this is what keeps a request in bounds. That is the model's answer
 * being held to the music commands and their options (`intentModel.ts`), and
 * each command's own handler running as it would for a typed slash command,
 * as the member who asked. This keeps the cost down and the bot quiet.
 */

/** Longer than this and it is not a request to a music bot. */
export const MAX_REQUEST_CHARS = 300;

/**
 * What they asked, without the bot's mention: null for nothing but the
 * mention. Characters that do not show (controls, zero-width, bidi marks) are
 * taken out, so what the model reads is what people in the channel see.
 */
export function requestText(content: string, botId: string): string | null {
	const text = content
		.replaceAll(new RegExp(`<@!?${botId}>`, "g"), " ")
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	return text || null;
}

/**
 * Whether `content` has one of the bot's `names` in it as a word ("amhra
 * skip", "Amhra, what's this?"), whatever its case, and not inside another
 * word ("camhrage"). Names under three letters are passed over: too common.
 */
export function namesBot(content: string, names: (string | null | undefined)[]): boolean {
	const text = content.normalize("NFKC").toLowerCase();
	return names.some((name) => {
		const wanted = name?.normalize("NFKC").toLowerCase().trim();
		if (!wanted || [...wanted].length < 3) return false;
		const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u").test(text);
	});
}

/**
 * The language a typed request looks to be in, as the speech recogniser
 * would report it, for which language answers come back in: by its script,
 * since there is no recogniser's guess to go on. English for anything else.
 */
export function typedLanguage(text: string): "en" | "ja" | "ko" | "zh" {
	if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "ja";
	if (/\p{Script=Hangul}/u.test(text)) return "ko";
	if (/\p{Script=Han}/u.test(text)) return "zh";
	return "en";
}

/** How often requests may come, per member and per server. */
export interface RateLimits {
	/** Requests per member in each window. */
	perMember: number;
	/** Requests per server in each window, everyone's together. */
	perGuild: number;
	windowMs: number;
}

export const DEFAULT_LIMITS: RateLimits = { perMember: 5, perGuild: 20, windowMs: 60_000 };

/**
 * Counts requests in a sliding window, and lets one request per member be
 * read at a time: a second while the first is still with the model waits its
 * turn by being turned away, so nobody can pile them up.
 */
export class RequestLimiter {
	private readonly times = new Map<string, number[]>();
	private readonly busy = new Set<string>();

	constructor(private readonly limits: RateLimits = DEFAULT_LIMITS) {}

	/**
	 * Whether a request from `userId` in `guildId` may go ahead now; counted
	 * if so. Call {@link done} with the same ids when it has finished.
	 */
	take(guildId: string, userId: string, now = Date.now()): "ok" | "busy" | "limited" {
		const member = `${guildId}:${userId}`;
		if (this.busy.has(member)) return "busy";
		const mine = this.recent(member, now);
		const theirs = this.recent(guildId, now);
		if (mine.length >= this.limits.perMember || theirs.length >= this.limits.perGuild) return "limited";
		mine.push(now);
		theirs.push(now);
		this.times.set(member, mine);
		this.times.set(guildId, theirs);
		this.busy.add(member);
		return "ok";
	}

	done(guildId: string, userId: string) {
		this.busy.delete(`${guildId}:${userId}`);
	}

	private recent(key: string, now: number) {
		const kept = (this.times.get(key) ?? []).filter((at) => now - at < this.limits.windowMs);
		if (kept.length) this.times.set(key, kept);
		else this.times.delete(key);
		return kept;
	}
}

/**
 * Whether a member with `permissions` in the channel may use a slash command
 * that needs `required` (its default member permissions; null for none):
 * Discord checks this for a typed one, so a mention must not get round it.
 * Nor may anyone who cannot use the bot's commands in that channel at all.
 */
export function mayUse(
	permissions: Readonly<PermissionsBitField> | null,
	required: string | bigint | null | undefined,
): boolean {
	if (!permissions) return false;
	// An administrator has every permission: `has` counts that.
	if (!permissions.has(PermissionFlagsBits.UseApplicationCommands)) return false;
	if (required === null || required === undefined) return true;
	const bits = BigInt(required);
	// Discord reads "0" as admins only; `has(0n)` would let everyone through.
	if (bits === BigInt(0)) return permissions.has(PermissionFlagsBits.Administrator);
	return permissions.has(bits);
}

