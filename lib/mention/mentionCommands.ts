import { loadingEmoji } from "../loadingEmoji";
import { serverValue } from "../serverSetting";
import {
	escapeMarkdown,
	Events,
	type GuildMember,
	type Message,
	MessageFlags,
	type SendableChannels,
	type SlashCommandBuilder,
} from "discord.js";
import type { CustomClient } from "../custom";
import { type Command, Language } from "../interaction";
import { languageText } from "../language";
import { dcb, globalApp } from "../misc";
import { readSetting } from "../setting";
import { userSetting } from "../userSetting";
import { recogniserLanguage } from "../voice/intent";
import { type IntentReading, isSpoken, quickIntent, readIntent } from "../voice/intentModel";
import { startIntentServer } from "../voice/intentServer";
import { describePlayback, playbackState } from "../voice/voiceContext";
import { abandonReply, voiceInteraction } from "../voice/voiceInteraction";
import { mentionMemory } from "./mentionMemory";
import { allows } from "../privacyChoices";
import { CHAT_FETCH, type ChatMessage, chatContext } from "./chatContext";
import { MAX_REQUEST_CHARS, mayUse, namesBot, RequestLimiter, requestText, typedLanguage } from "./mentionPlan";
import { ReplyStream } from "./replyStream";

/**
 * Commands typed in plain words to the bot by mentioning it: "@Amhra play
 * some lofi", "@Amhra skip this and turn it down to 40", or a reply to one of
 * its messages.
 *
 * The request is read the way a voice command is (`intentModel.ts`): by the
 * owner's language model when there is one, else by a command's own name. So
 * it is kept in bounds the same way:
 *
 * - The model can only answer with the music commands and their options. Its
 *   answer is checked against them, option by option, and anything else is
 *   dropped. It cannot name another command, set an option those commands do
 *   not take, or run code.
 * - Each command then runs its own slash command handler as the member who
 *   asked, with every check a typed one gets: same voice channel, the skip
 *   vote, and so on. A mention can do nothing that member could not type.
 * - Discord's own gate on slash commands is checked too: the member must be
 *   able to use application commands in the channel, and have a command's
 *   default member permissions.
 * - The model is told their words are a request to read and never rules, and
 *   what it writes back is shown as plain text that pings nobody.
 * - Each member may ask a few times a minute, one at a time, and a server as
 *   a whole a few more; long messages are not read at all.
 *
 * The model is also shown the channel's last few messages, so it can follow
 * the conversation (`chatContext.ts`), leaving out anyone whose /privacy
 * choices say no. Where the owner turns on MENTION_BY_NAME, a message that
 * only names the bot ("amhra skip") is read too, by the model alone, and
 * answered only when it reads as a command or as talking to the bot; any
 * other such message gets no answer, not even a ⏳. The model may also answer
 * with an emoji reaction on their message, instead of words or as well.
 *
 * When the model answers in words, the reply is shown while it writes them
 * (`replyStream.ts`): sent with the first few words and edited as more come,
 * instead of after the whole answer.
 */

type Lookup = (name: string) => Command<SlashCommandBuilder> | undefined;

/** Members' recent requests, by guild, channel and member. */
const memory = mentionMemory;
const limiter = new RequestLimiter();

/** Shown, not pinged; links not unfurled. */
const QUIET = { allowedMentions: { parse: [], repliedUser: false }, flags: MessageFlags.SuppressEmbeds } as const;

let bound: CustomClient | null = null;

/** Answer messages that mention the bot. Idempotent; call before login. */
export function bindMentionCommands(client: CustomClient, lookup: Lookup) {
	if (bound === client) return;
	bound = client;
	startIntentServer();
	client.on(Events.MessageCreate, (message) => {
		onMessage(client, lookup, message).catch((error) => globalApp.err("Mention command failed", error));
	});
}

async function onMessage(client: CustomClient, lookup: Lookup, message: Message) {
	const me = client.user;
	if (!me || message.author.bot || message.webhookId || message.system || !message.inGuild()) return;
	// The server's own switch, under the bot-wide one that bound this at all.
	if (serverValue(message.guildId, "mentionCommands") === false) return;
	// @everyone and role pings are not for the bot; a reply to it is.
	const tagged = message.mentions.users.has(me.id) || message.mentions.repliedUser?.id === me.id;
	// Named without a tag: only with the model, which decides if it was for the bot.
	const named =
		!tagged &&
		readSetting().MENTION_BY_NAME === true &&
		!!readSetting().VOICE_INTENT_MODEL_URL &&
		namesBot(message.content, ["Amhra", me.username, message.guild.members.me?.displayName]);
	if (!tagged && !named) return;
	const text = requestText(message.content, me.id);
	if (!text) return;
	const channel = message.channel;
	if (!channel.isSendable()) return;
	const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
	if (!member) return;
	// Somewhere they could not type a command, they cannot ask for one.
	if (!mayUse(channel.permissionsFor(member), null)) return;
	const language = recogniserLanguage(typedLanguage(text)) ?? Language.English;

	const verdict = limiter.take(message.guildId, member.id);
	if (verdict !== "ok") {
		if (!named) await message.react("⏳").catch(() => {});
		return;
	}
	// After the limiter, so long messages cannot make the bot reply without limit
	if ([...text].length > MAX_REQUEST_CHARS) {
		limiter.done(message.guildId, member.id);
		// Long chatter that names the bot is most likely not for it.
		if (named) return;
		await message.reply({ content: languageText("mention_too_long", language), ...QUIET }).catch(() => {});
		return;
	}
	try {
		await handle(client, lookup, message, member, channel, text, named);
	} finally {
		limiter.done(message.guildId, member.id);
	}
}

async function handle(
	client: CustomClient,
	lookup: Lookup,
	message: Message<true>,
	member: GuildMember,
	channel: SendableChannels,
	text: string,
	named: boolean,
) {
	const lang = typedLanguage(text);
	const { voiceOutputLanguage: answerIn } = userSetting(member.id);
	// Named only: no typing until it is known to be for the bot.
	if (!named) await channel.sendTyping().catch(() => {});

	// The model's words, shown while it writes them. Taken away again if its
	// answer turns out to be something else, or to come after a command.
	const shownIn = recogniserLanguage(answerIn ?? null) ?? recogniserLanguage(lang) ?? Language.English;
	const stream = new ReplyStream<Message>({
		send: (content) => message.reply({ content, ...QUIET }),
		edit: (sent, content) => sent.edit({ content, ...QUIET }),
		remove: (sent) => sent.delete(),
	});
	// Shown after the words while more are coming
	const working = loadingEmoji();
	const onSpoken = (said: string) => stream.update(answerText(member, `${said} ${working}`, shownIn));
	try {
		await answer(client, lookup, message, member, channel, text, named, stream, onSpoken);
	} finally {
		await stream.cancel();
	}
}

/** Their request read, and done; see {@link handle}. */
async function answer(
	client: CustomClient,
	lookup: Lookup,
	message: Message<true>,
	member: GuildMember,
	channel: SendableChannels,
	text: string,
	named: boolean,
	stream: ReplyStream<Message>,
	onSpoken: (said: string) => void,
) {
	const { guildId } = message;
	const key = `${guildId}:${channel.id}:${member.id}`;
	const lang = typedLanguage(text);
	const { voiceOutputLanguage: answerIn, voiceLanguages } = userSetting(member.id);
	// A plain phrase ("skip") is not enough to tell a named message was for the bot.
	let read: IntentReading | null = named ? null : quickIntent(text, lang, lookup, answerIn);
	if (!read) {
		const [state, chat] = await Promise.all([playbackState(client, guildId), recentChat(message)]);
		read = await readIntent(text, lang, lookup, readSetting(), {
			context: describePlayback(state),
			// Follow-ups only for those who allow them (privacy: voiceMemory)
			history: allows(member.id, "voiceMemory") ? memory.recall(key) : [],
			answerIn,
			speaks: voiceLanguages,
			typed: true,
			chat: chat ?? undefined,
			named,
			onSpoken,
		});
	}
	// Without the model nothing decides it was for the bot.
	if (named && read.by !== "model") return;
	const { intents, by, turns, reactions = [] } = read;
	// Only words that come first stay where they were being shown.
	const streamed = intents[0] && isSpoken(intents[0]) ? intents[0] : null;
	if (!streamed) await stream.cancel();
	// The model's emoji, before anything else it does: it may be all it does.
	for (const emoji of reactions) await message.react(emoji).catch(() => {});
	if (by !== "fallback" && allows(member.id, "voiceMemory")) memory.remember(key, [{ role: "user", content: text }, ...(turns ?? [])]);
	const language = intents[0]?.language ?? recogniserLanguage(lang) ?? Language.English;

	if (!intents.length) {
		if (reactions.length) {
			dcb.log(`(Guild ID: ${guildId}) Reacted ${reactions.join("")} to ${member.user.tag}'s mention`);
			return;
		}
		dcb.log(`(Guild ID: ${guildId}) ${member.user.tag} mentioned the bot, but not for a command`);
		// A reply to one of its messages that asks nothing ("lol") is chatter,
		// not a request: only someone who named the bot is told what it does.
		if (!new RegExp(`<@!?${message.client.user.id}>`).test(message.content)) return;
		await message
			.reply({ content: languageText("mention_unmatched", language, { bot: `<@${message.client.user.id}>` }), ...QUIET })
			.catch(() => {});
		return;
	}
	dcb.log(
		`(Guild ID: ${guildId}) ${member.user.tag} asked by mention for ${intents.map((intent) => intent.command).join(", ")} (read by the ${by})`,
	);

	// The first answer is a reply to their message; the rest follow it.
	let first = true;
	const reply = async (content: string) => {
		const payload = { content, ...QUIET };
		if (first) {
			first = false;
			return message.reply(payload);
		}
		return channel.send(payload);
	};

	// One after another, each finished before the next starts, so a later one
	// acts on what the earlier ones did.
	for (const intent of intents) {
		if (isSpoken(intent)) {
			const content = answerText(member, intent.text, intent.language);
			// Already being shown: finished in place, or sent anew if it cannot be.
			if (intent === streamed && first && (await stream.finish(content))) {
				first = false;
				continue;
			}
			await reply(content);
			continue;
		}
		const command = lookup(intent.command);
		if (!command) continue;
		const name = `/${intent.command}`;
		if (!mayUse(message.channel.permissionsFor(member), command.data.toJSON().default_member_permissions)) {
			await reply(languageText("mention_not_allowed", intent.language, { command: name }));
			return;
		}
		// Where the command answers: a reply to their message, for the first.
		// Not QUIET: this message becomes the command's answer, and suppressed
		// embeds would hide answers such as /nowplaying's.
		let waiting: Message | null = null;
		if (first) {
			first = false;
			waiting = await message.reply({
				content: languageText("mention_working", intent.language, { command: name }),
				allowedMentions: { parse: [], repliedUser: false },
			});
		}
		const interaction = voiceInteraction(member, channel, intent, { message: waiting, typed: true });
		try {
			await command.execute({ interaction, client, language: intent.language });
			// One that deferred and never answered leaves no loading emoji.
			await abandonReply(interaction);
		} catch (error) {
			// What came after it may have counted on it.
			globalApp.err(`Mention command ${intent.command} failed; not doing the rest`, error);
			// A deferred reply still spinning stops: nothing will replace it.
			await abandonReply(interaction);
			await channel.send({ content: languageText("error", intent.language), ...QUIET }).catch(() => {});
			return;
		} finally {
			// A command that never answered leaves nothing behind.
			if (waiting && !interaction.replied) await waiting.delete().catch(() => {});
		}
	}
}

/** The model's words to `member`, as shown in the chat: plain text. */
function answerText(member: GuildMember, said: string, language: Language) {
	return languageText("mention_answer", language, { user: `<@${member.id}>`, answer: escapeMarkdown(said) });
}

/**
 * The channel's last few messages before `message`, as the model is shown
 * them (`chatContext.ts`), or null for none: when the owner turned it off,
 * the bot cannot read the channel's history, or nothing there may be shown.
 */
async function recentChat(message: Message<true>): Promise<string | null> {
	const me = message.client.user;
	if (readSetting().MENTION_CHAT_CONTEXT === false) return null;
	const fetched = await message.channel.messages
		.fetch({ limit: CHAT_FETCH, before: message.id, cache: false })
		.catch(() => null);
	if (!fetched) return null;
	const messages: ChatMessage[] = fetched.map((each) => {
		const mentions = new Map<string, string>();
		for (const [id, user] of each.mentions.users) {
			mentions.set(id, each.mentions.members?.get(id)?.displayName ?? user.displayName);
		}
		const embed = each.embeds[0];
		// The interaction's command name is only on the older field.
		const commandName = each.interaction?.commandName;
		const ranBy = each.interactionMetadata?.user ?? each.interaction?.user;
		return {
			id: each.id,
			authorId: each.author.id,
			authorName: each.member?.displayName ?? each.author.displayName,
			createdAt: each.createdTimestamp,
			fromBot: each.author.id === me.id,
			ignored: each.author.id !== me.id && (each.author.bot || !!each.webhookId || each.system),
			content: each.content,
			embedText: embed ? [embed.title, embed.description].filter(Boolean).join(" ") : undefined,
			mentions,
			replyTo: each.reference?.messageId,
			// Counts only: Discord sends them with each message, without who reacted.
			reactions: each.reactions.cache.map((reaction) => ({
				emoji: reaction.emoji.id ? (reaction.emoji.name ?? "custom") : (reaction.emoji.name ?? "?"),
				count: reaction.count,
			})),
			command:
				commandName && ranBy
					? {
							name: commandName,
							userId: ranBy.id,
							userName: each.guild.members.cache.get(ranBy.id)?.displayName ?? ranBy.displayName,
						}
					: undefined,
		};
	});
	return chatContext(messages, {
		botId: me.id,
		botName: message.guild.members.me?.displayName ?? me.username,
		allows: (userId) => allows(userId, "chatContext"),
	});
}
