/**
 * Amhra's animated loading emoji (loading1, loading2 and loading3), shown
 * while the bot works on something: one picked at random each time.
 *
 * They are looked up by name once the bot has logged in: first among the
 * application's own emoji, which work in every server, then among the
 * emoji of the servers it is in. Until then, or if none are found, the
 * plain "…" stands in for them.
 */
import type { Client } from "discord.js";
import { dcb } from "./misc";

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

/** Look the emoji up; call once the client is ready. */
export async function findLoadingEmojis(client: Client<true>) {
	const own = await client.application.emojis.fetch().catch(() => null);
	found = loadingEmojiText(own?.values() ?? []);
	if (!found.length) found = loadingEmojiText(client.emojis.cache.values());
	dcb.log(
		found.length
			? `Loading emoji: ${found.join(" ")}`
			: `No loading emoji (${LOADING_EMOJI_NAMES.join(", ")}) found; using "…"`,
	);
}
