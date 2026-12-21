/**
 * Discord's Message Content Intent, which the bot needs to read plain
 * messages that name it without tagging it ("Amhra, what is playing?").
 *
 * Discord refuses the whole login when the bot asks for the intent and it is
 * not switched on in the developer portal. So rather than an owner having to
 * get two switches in step, the bot asks Discord before logging in whether
 * the portal allows it, and asks for the intent only then.
 */
import { ApplicationFlags, GatewayIntentBits, IntentsBitField, Routes } from "discord.js";
import type { Client } from "discord.js";

/** The portal flags that mean the intent may be asked for (verified or not). */
const CONTENT_FLAGS = ApplicationFlags.GatewayMessageContent | ApplicationFlags.GatewayMessageContentLimited;

/** Whether the application's flags say the portal allows the intent. */
export function contentIntentAllowed(flags: number | null | undefined): boolean {
	return typeof flags === "number" && (flags & CONTENT_FLAGS) !== 0;
}

/** What the portal said at start; null until asked, or when it could not be asked. */
let allowed: boolean | null = null;

/** Whether the bot can read plain messages now, for warnings and the dashboard. */
export function canReadNames(client: Client): boolean {
	return client.options.intents.has(GatewayIntentBits.MessageContent);
}

/** Why plain messages that name the bot go unread: a code, and its English. */
export interface Unread {
	code: "portal" | "unchecked";
	text: string;
}

/**
 * Why plain messages that name the bot go unread, or null when they are read.
 * Shown beside each server's switch.
 */
export function namesUnreadReason(client: Client): Unread | null {
	if (canReadNames(client)) return null;
	if (allowed === false) {
		return {
			code: "portal",
			text: "Not working yet: turn on Message Content Intent under Bot in the Discord developer portal, then restart the bot.",
		};
	}
	return { code: "unchecked", text: "Not working yet: the bot could not check the Discord developer portal at start. Restart it to try again." };
}

/**
 * Add the intent to `client` when the portal allows it. Call before login,
 * with the token the bot will log in with. Never throws: on any failure the
 * bot logs in without it, as it always could.
 */
export async function enableContentIntent(client: Client, token: string, log: (text: string) => void) {
	// Kept so it can be cleared once the race is over.
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		client.rest.setToken(token);
		const app = (await Promise.race([
			client.rest.get(Routes.currentApplication()),
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error("timed out")), 10_000);
			}),
		])) as { flags?: number };
		allowed = contentIntentAllowed(app.flags);
	} catch (error) {
		log(`Could not ask Discord whether the Message Content Intent is on (${String(error)}); the bot will not hear its name in plain messages`);
		return;
	} finally {
		// Do not leave a 10 s timer behind after a quick answer.
		clearTimeout(timer);
	}
	if (!allowed) {
		log("Message Content Intent is off in the Discord developer portal, so the bot will not hear its name in plain messages (\"Amhra, skip\"). Turn it on under Bot, then restart");
		return;
	}
	// The client froze its intents when it was made; give it a new set.
	client.options.intents = new IntentsBitField(client.options.intents).add(GatewayIntentBits.MessageContent).freeze();
}
