/**
 * Amhra's animated loading emoji (loading1, loading2 and loading3), shown
 * while the bot works on something: one picked at random each time.
 *
 * They are looked up by name once the bot has logged in, among the
 * application's own emoji only, which work in every server. Emoji of the
 * servers it is in are never used, since any server could add one with the
 * same name. Until then, or if none are found, the plain "…" stands in for
 * them. A failed lookup is tried again every few minutes.
 */
import type { Client } from "discord.js";
import { logger } from "./log/logger";

const log = logger("bot");

export const LOADING_EMOJI_NAMES = ["loading1", "loading2", "loading3"] as const;

/** As much of an emoji as this needs. */
export interface NamedEmoji {
	id: string | null;
	name: string | null;
	animated: boolean | null;
}

let found: string[] = [];

/** The loading emoji among `emoji`, as message text, in name order. */
export function loadingEmojiText(emoji: Iterable<NamedEmoji>): string[] {
	const byName = new Map<string, string>();
	for (const e of emoji) {
		if (!e.id || !e.name) continue;
		if (!(LOADING_EMOJI_NAMES as readonly string[]).includes(e.name)) continue;
		if (byName.has(e.name)) continue;
		byName.set(e.name, `<${e.animated ? "a" : ""}:${e.name}:${e.id}>`);
	}
	return LOADING_EMOJI_NAMES.flatMap((name) => byName.get(name) ?? []);
}

/** One of `emoji` at random, or `fallback` if there are none. */
export function pickLoading(emoji: readonly string[], fallback: string, random = Math.random): string {
	return emoji.length ? emoji[Math.floor(random() * emoji.length)]! : fallback;
}

/** A loading emoji to show now, or `fallback` while none are known. */
export function loadingEmoji(fallback = "…"): string {
	return pickLoading(found, fallback);
}

/** How long after a failed lookup it is tried again. */
export const LOADING_EMOJI_RETRY_MS = 5 * 60_000;

/**
 * Look the emoji up; call once the client is ready. A lookup that fails is
 * tried again after `retryMs`, until one gets through.
 */
export async function findLoadingEmojis(client: Client<true>, retryMs = LOADING_EMOJI_RETRY_MS) {
	const own = await client.application.emojis.fetch().catch((error) => {
		log.warn(`Could not fetch the application's emoji, trying again in ${Math.round(retryMs / 1000)} s`, { error });
		return null;
	});
	if (!own) {
		setTimeout(() => void findLoadingEmojis(client, retryMs), retryMs).unref?.();
		return;
	}
	found = loadingEmojiText(own.values());
	log.info(found.length
			? `Loading emoji: ${found.join(" ")}`
			: `No loading emoji (${LOADING_EMOJI_NAMES.join(", ")}) found; using "…"`);
}
