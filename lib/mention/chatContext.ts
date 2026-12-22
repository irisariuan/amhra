/**
 * The few chat lines the model sees with a request made by mentioning the
 * bot, so it can follow the conversation: "@Amhra play the one Mia just
 * posted", "@Amhra skip, like Ken said". Pure, so it is tested without
 * Discord; mentionCommands.ts fetches the messages and asks who allows it.
 *
 * Kept small on purpose, whatever the channel holds:
 *
 * - Only the messages just before the request, and only from the last
 *   {@link CHAT_WINDOW_MS}.
 * - At most {@link MAX_CHAT_LINES} lines, each cut to
 *   {@link MAX_LINE_CHARS}, and {@link MAX_CHAT_CHARS} in all; the oldest
 *   go first.
 * - Nothing of anyone whose /privacy choices say no (`chatContext`): not
 *   their messages, nor the bot's answers to them, nor their command runs.
 * - Other bots, webhooks and system messages are left out.
 * - Reactions show as counts only ("👍 3"), never who reacted, and at most
 *   {@link MAX_REACTIONS} kinds a line.
 *
 * Nothing here is kept: it is built when someone tags the bot, and thrown
 * away once the model has answered.
 */

/** How many messages to fetch before the request. */
export const CHAT_FETCH = 20;
/** Messages older than this, before the request, are not context. */
export const CHAT_WINDOW_MS = 30 * 60 * 1000;
/** The most lines the model is shown. */
export const MAX_CHAT_LINES = 10;
/** Each line's text is cut to this. */
export const MAX_LINE_CHARS = 200;
/** All lines together are kept under this; the oldest go first. */
export const MAX_CHAT_CHARS = 1500;
/** The bot's message someone replies to is cut to this. */
export const MAX_REPLIED_CHARS = 500;
/** The most kinds of reaction shown on a line; the most used first. */
export const MAX_REACTIONS = 5;
/** Names are cut to this. */
const MAX_NAME_CHARS = 32;

/** What is needed of a chat message, read from Discord. */
export interface ChatMessage {
	id: string;
	authorId: string;
	/** Their name as the server shows it. */
	authorName: string;
	createdAt: number;
	/** Written by this bot. */
	fromBot: boolean;
	/** Written by another bot, a webhook, or Discord itself. */
	ignored: boolean;
	/** Its text; empty when Discord does not send it. */
	content: string;
	/** The text of its first embed, for the bot's answers that are embeds. */
	embedText?: string;
	/** Whom its mentions name: id to the name to show. */
	mentions: Map<string, string>;
	/** The message it replies to, if any. */
	replyTo?: string;
	/**
	 * Its reactions: each emoji (or a custom one's name) and how many reacted
	 * with it. Never who did.
	 */
	reactions?: { emoji: string; count: number }[];
	/** The slash command this message answers, and who ran it. */
	command?: { name: string; userId: string; userName: string };
}

/** Text as one plain line: no controls, invisible marks or line breaks. */
function plain(text: string) {
	return text
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function cut(text: string, max: number) {
	const chars = [...text];
	return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/**
 * A name that cannot pass itself off as part of the line's frame, nor as the
 * bot: brackets, colons and parentheses are taken out, and only the bot's
 * own lines say "(this bot)".
 */
function name(text: string) {
	return cut(plain(text).replace(/[[\]:()]/g, "") || "someone", MAX_NAME_CHARS);
}

/**
 * Mentions as names: "<@123>" becomes "@Mia", the bot "@Amhra", and anyone
 * who said no, or whose name is not known, "@someone".
 */
function readable(message: ChatMessage, botId: string, botName: string, allows: (userId: string) => boolean) {
	return message.content.replace(/<@!?(\d+)>/g, (_, id: string) => {
		if (id === botId) return `@${name(botName)}`;
		const named = allows(id) ? message.mentions.get(id) : undefined;
		return `@${named ? name(named) : "someone"}`;
	});
}

/** " (reactions: 👍 3, :pog: 1)", or nothing for a message without any. */
function reacted(message: ChatMessage) {
	const shown = (message.reactions ?? [])
		.filter((reaction) => reaction.count > 0)
		.sort((a, b) => b.count - a.count)
		.slice(0, MAX_REACTIONS)
		.map((reaction) => `${cut(plain(reaction.emoji).replace(/[[\]:(),]/g, ""), MAX_NAME_CHARS) || "?"} ${reaction.count}`);
	return shown.length ? ` (reactions: ${shown.join(", ")})` : "";
}

/**
 * The lines the model is shown, oldest first, or null for none. `messages`
 * are those before the request, in any order; `allows` says whether a person
 * lets their messages be used.
 */
export function chatContext(
	messages: ChatMessage[],
	{
		botId,
		botName = "Amhra",
		now = Date.now(),
		allows,
	}: { botId: string; botName?: string; now?: number; allows: (userId: string) => boolean },
): string | null {
	const authors = new Map(messages.map((message) => [message.id, message.authorId]));
	const lines: string[] = [];
	const ordered = [...messages].sort((a, b) => a.createdAt - b.createdAt);
	for (const message of ordered) {
		if (message.ignored || now - message.createdAt > CHAT_WINDOW_MS) continue;
		if (message.fromBot) {
			// Its answers say what was asked: nothing of those who said no.
			if (message.command && !allows(message.command.userId)) continue;
			if (message.replyTo) {
				const to = authors.get(message.replyTo);
				if (to === undefined || (to !== botId && !allows(to))) continue;
			}
		} else if (!allows(message.authorId)) {
			continue;
		}
		const words = plain(readable(message, botId, botName, allows)) || plain(message.embedText ?? "");
		const who = message.fromBot ? `${name(botName)} (this bot)` : name(message.authorName);
		const ran = message.command ? `, answering /${name(message.command.name)} from ${name(message.command.userName)}` : "";
		if (!words && !ran) continue;
		lines.push(`[${who}${ran}]: ${cut(words || "(no text)", MAX_LINE_CHARS)}${reacted(message)}`);
	}
	const kept = lines.slice(-MAX_CHAT_LINES);
	while (kept.length && kept.join("\n").length > MAX_CHAT_CHARS) kept.shift();
	return kept.length ? kept.join("\n") : null;
}

/**
 * The bot's own message a request replies to, as one line for the model, or
 * null when it may not be shown: like the lines above, nothing the bot said
 * to someone who said no. `answered` is whom that message itself replied to;
 * undefined when that is not known, such as when their message is gone.
 */
export function repliedTo(
	message: ChatMessage,
	answered: string | undefined,
	{ botId, botName = "Amhra", allows }: { botId: string; botName?: string; allows: (userId: string) => boolean },
): string | null {
	if (!message.fromBot) return null;
	if (message.command && !allows(message.command.userId)) return null;
	if (message.replyTo && (answered === undefined || (answered !== botId && !allows(answered)))) return null;
	// Its later answers reply to nothing, but still name whom they are for.
	for (const [, id] of message.content.matchAll(/<@!?(\d+)>/g)) if (id !== botId && !allows(id as string)) return null;
	const words = [plain(readable(message, botId, botName, allows)), plain(message.embedText ?? "")].filter(Boolean).join(" ");
	return words ? cut(words, MAX_REPLIED_CHARS) : null;
}
