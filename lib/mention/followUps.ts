/**
 * Who the bot is in the middle of a chat with: once it has answered someone,
 * their next messages in that channel are read too, with no tag, name or
 * reply, for a while after ({@link FOLLOW_UP_SECONDS} unless
 * MENTION_FOLLOW_UP_SECONDS is set). Each answer starts the time again.
 *
 * Such a message may as well be for someone else in the channel, so the model
 * decides, as it does for one that only names the bot. After
 * {@link MAX_MISSES} in a row that were not for the bot, the chat is over.
 *
 * What others wrote in the channel is not shown to the model with such a
 * message, only with one that tags or names the bot.
 *
 * Nobody's are read before the bot has told them so, once, under its first
 * answer to them since this existed (`followUpsToldAt` in userSetting.ts).
 *
 * Only ids and times are held, in memory; no message is.
 */

/** How long after the bot's answer their next messages are read. */
export const FOLLOW_UP_SECONDS = 60;
/** This many messages in a row that were not for the bot end the chat. */
export const MAX_MISSES = 2;

/**
 * What came of a message: the bot answered or ran something, only gave a
 * reaction, or found nothing in it for the bot.
 */
export type Outcome = "answered" | "reacted" | "nothing";

export class FollowUps {
	private readonly chats = new Map<string, { answeredAt: number; misses: number }>();

	/** `forMs` is asked each time, so a changed setting applies at once. */
	constructor(private readonly forMs: () => number) {}

	/** The bot has just finished with a message from `key`. */
	after(key: string, outcome: Outcome, now = Date.now()) {
		if (outcome === "answered") {
			for (const other of [...this.chats.keys()]) if (!this.isOpen(other, now)) this.chats.delete(other);
			this.chats.set(key, { answeredAt: now, misses: 0 });
			return;
		}
		const chat = this.chats.get(key);
		if (outcome === "nothing" && chat && ++chat.misses >= MAX_MISSES) this.chats.delete(key);
	}

	/** Whether the next message from `key` may belong to a chat with the bot. */
	isOpen(key: string, now = Date.now()): boolean {
		const chat = this.chats.get(key);
		return !!chat && now - chat.answeredAt < this.forMs();
	}
}

/**
 * Whether an untagged message is plainly for someone else, so the model need
 * not be asked: it replies to another person, tags anyone, or is a command
 * for another bot ("!play lofi", "m!play lofi").
 */
export function forSomeoneElse(message: { content: string; repliesToOther: boolean; tagsAnyone: boolean }): boolean {
	return message.repliesToOther || message.tagsAnyone || /^\s*(?:[!.$%&;~>+\-=?/]{1,2}|\p{L}{1,3}[!?.])\p{L}/u.test(message.content);
}
