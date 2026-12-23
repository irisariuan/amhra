import { loadingEmoji } from "../loadingEmoji";
import { commandOff, commandOffText, commandRefusal, logBlockRefused } from "../moderation";
import { memberBlockFor } from "../memberBlock";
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
import { scopeOf, withVoiceScope } from "../fleet/scope";
import { type Command, Language } from "../interaction";
import { languageText } from "../language";
import { logger } from "../log/logger";
import { readSetting } from "../setting";
import { setUserSetting, userSetting } from "../userSetting";
import { recogniserLanguage } from "../voice/intent";
import { type IntentReading, isSpoken, quickIntent, readIntent, writeWithModel } from "../voice/intentModel";
import { startIntentServer } from "../voice/intentServer";
import { helperConnectionIn } from "../voice/native";
import { describePlayback, playbackState } from "../voice/voiceContext";
import { abandonReply, type Held, heldReplies, voiceInteraction } from "../voice/voiceInteraction";
import { mentionMemory } from "./mentionMemory";
import { allows } from "../privacyChoices";
import { CHAT_FETCH, type ChatMessage, chatContext, repliedTo } from "./chatContext";
import { FOLLOW_UP_SECONDS, FollowUps, forSomeoneElse, type Outcome as ChatOutcome } from "./followUps";
import { MAX_REQUEST_CHARS, mayUse, namesBot, RequestLimiter, requestText, typedLanguage } from "./mentionPlan";
import { type Outcome, replyFrom, replyPrompt, withoutLinks } from "./naturalReply";
import { ReplyStream } from "./replyStream";
import { canReadNames, namesUnreadReason } from "./messageContent";
import { isAmhraUser } from "../agreement";
import { termsGate } from "../agreementNotice";

const log = logger("assistant");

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
 * choices say no. Where a server's "Hear its name" switch is on (the
 * default), a message that only names the bot ("amhra skip") is read too, by the model alone, and
 * answered only when it reads as a command or as talking to the bot; any
 * other such message gets no answer, not even a ⏳. The model may also answer
 * with an emoji reaction on their message, instead of words or as well.
 *
 * Under the same switch, once the bot has answered someone, their next
 * messages in the channel are read the same way for a minute, with no tag,
 * name or reply (`followUps.ts`); not for anyone whose "follow-ups" privacy
 * choice is off. For a reply to one of the bot's messages, the model is also
 * shown that message, however old it is.
 *
 * When the model answers in words, the reply is shown while it writes them
 * (`replyStream.ts`): sent with the first few words and edited as more come,
 * instead of after the whole answer.
 *
 * When the model read the request, the commands' plain-text answers ("🎶 Now
 * playing: …", "Volume set to 40%") are not posted as they are: the model is
 * shown them and writes one reply about all of it in its own words, in their
 * language (`naturalReply.ts`). Answers that have to be shown as they are
 * (embeds, buttons) still are. Without the model, or when it does not
 * answer, the fixed texts are posted as before. MENTION_NATURAL_REPLIES
 * false turns this off.
 */

type Lookup = (name: string) => Command<SlashCommandBuilder> | undefined;

/** Members' recent requests, by guild, channel and member. */
const memory = mentionMemory;
const limiter = new RequestLimiter();
/** Untagged messages have their own allowance, so chatter never uses up that for tags. */
const untaggedLimiter = new RequestLimiter();
/** Whom the bot has just answered, by the same key as {@link memory}. */
const followUps = new FollowUps(() => (readSetting().MENTION_FOLLOW_UP_SECONDS ?? FOLLOW_UP_SECONDS) * 1000);
/** Requests being handled now, by the same key; `done` settles when one is. */
const active = new Map<string, { heard: Heard; done: Promise<void> }>();
/** Where an untagged message waits for the one before it: one at a time, by the same key. */
const waiting = new Set<string>();

/**
 * How a message came to be read: it tags the bot or replies to it, only has
 * its name in it, or comes just after the bot answered its writer.
 */
type Heard = "tagged" | "name" | "followUp";

/** Shown, not pinged; links not unfurled. */
const QUIET = { allowedMentions: { parse: [], repliedUser: false }, flags: MessageFlags.SuppressEmbeds } as const;

let bound: CustomClient | null = null;
/** Said once that hearing the bot's name cannot work without the Message Content Intent. */
let warnedNoContent = false;

/** Answer messages that mention the bot. Idempotent; call before login. */
export function bindMentionCommands(client: CustomClient, lookup: Lookup) {
	if (bound === client) return;
	bound = client;
	startIntentServer();
	warnByName(client);
	client.on(Events.MessageCreate, (message) => {
		onMessage(client, lookup, message).catch((error) => log.error("Chat command failed", { guild: message.guildId, error }));
	});
}

async function onMessage(client: CustomClient, lookup: Lookup, message: Message) {
	const me = client.user;
	if (!me || message.author.bot || message.webhookId || message.system || !message.inGuild()) return;
	// The server's own switch, under the bot-wide one that bound this at all.
	if (serverValue(message.guildId, "mentionCommands") === false) return;
	// @everyone and role pings are not for the bot; a reply to it is.
	const tagged = message.mentions.users.has(me.id) || message.mentions.repliedUser?.id === me.id;
	// The server's switch for reading messages without a tag
	const untagged = !tagged && serverValue(message.guildId, "mentionByName") === true;
	// Without the intent untagged text comes empty, so say why once
	if (untagged && !warnedNoContent && !canReadNames(client)) {
		warnedNoContent = true;
		log.warn(`Hearing the bot's name is on, but it cannot read plain messages. ${namesUnreadReason(client)?.text}`);
	}
	// Without a tag: only with the model, which decides if it was for the bot.
	const readable = untagged && !!readSetting().VOICE_INTENT_MODEL_URL;
	const named = readable && namesBot(message.content, ["Amhra", me.username, message.guild.members.me?.displayName]);
	const key = `${message.guildId}:${message.channelId}:${message.author.id}`;
	const followsUp =
		readable &&
		(followUps.isOpen(key) || active.has(key)) &&
		allows(message.author.id, "voiceMemory") &&
		toldOfFollowUps(message.author.id) &&
		!forSomeoneElse({
			content: message.content,
			repliesToOther: !!message.reference,
			tagsAnyone: message.mentions.users.size > 0 || message.mentions.roles.size > 0 || message.mentions.everyone,
		});
	if (!tagged && !named && !followsUp) return;
	const text = requestText(message.content, me.id);
	if (!text) return;
	// Sent while the bot was still on their last one: after it, not lost. A
	// tagged one waits only for untagged ones, which may be mere chatter; for
	// another tagged one it is turned away with a ⏳ below.
	if (active.has(key) && !tagged) {
		if (waiting.has(key)) return;
		waiting.add(key);
	}
	try {
		for (let last = active.get(key); last && !(tagged && last.heard === "tagged"); last = active.get(key)) await last.done;
	} finally {
		if (!tagged) waiting.delete(key);
	}
	// Asked again after that wait: the last one may not have been for the bot,
	// and a switch or their choice may have been turned off meanwhile.
	if (serverValue(message.guildId, "mentionCommands") === false) return;
	if (!tagged && serverValue(message.guildId, "mentionByName") !== true) return;
	const stillOpen = followsUp && followUps.isOpen(key) && allows(message.author.id, "voiceMemory");
	const heard: Heard | null = tagged ? "tagged" : named ? "name" : stillOpen ? "followUp" : null;
	if (!heard) return;
	const channel = message.channel;
	if (!channel.isSendable()) return;
	const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
	if (!member) return;
	// Somewhere they could not type a command, they cannot ask for one.
	if (!mayUse(channel.permissionsFor(member), null)) return;
	const language = recogniserLanguage(typedLanguage(text)) ?? Language.English;
	// Blocked from the bot, or outside the server's music channels (lib/moderation.ts)
	const refusal = commandRefusal(
		message.guildId,
		member.id,
		"mention",
		language,
		{ id: channel.id, parentId: "parentId" in channel ? channel.parentId : null },
		member,
	);
	if (refusal) {
		if (memberBlockFor(message.guildId, member.id)) logBlockRefused(message.guildId, member.id, "mention");
		// Untagged chatter is let be
		if (heard === "tagged") await message.reply({ content: refusal, ...QUIET }).catch(() => {});
		return;
	}

	// Nothing runs for someone who has not agreed to the terms. Tagged, they
	// are asked to; untagged, it may not have been for the bot at all.
	if (!isAmhraUser(member.id)) {
		if (heard === "tagged") await message.reply({ ...termsGate(language), ...QUIET }).catch(() => {});
		return;
	}
	const limits = heard === "tagged" ? limiter : untaggedLimiter;
	const verdict = limits.take(message.guildId, member.id);
	if (verdict !== "ok") {
		if (heard === "tagged") await message.react("⏳").catch(() => {});
		return;
	}
	// After the limiter, so long messages cannot make the bot reply without limit
	if ([...text].length > MAX_REQUEST_CHARS) {
		limits.done(message.guildId, member.id);
		// Long untagged chatter is most likely not for it.
		if (heard !== "tagged") {
			followUps.after(key, "nothing");
			return;
		}
		await message.reply({ content: languageText("mention_too_long", language), ...QUIET }).catch(() => {});
		return;
	}
	// Starts after `active` is set, so it cannot finish and clear it first
	const run = Promise.resolve().then(async () => {
		try {
			const outcome = await handle(client, lookup, message, member, channel, text, heard);
			if (outcome === "answered") await tellOfFollowUps(client, message, channel, language);
			// From when it was answered, not when it was asked
			followUps.after(key, outcome);
		} finally {
			limits.done(message.guildId, member.id);
			active.delete(key);
		}
	});
	active.set(key, { heard, done: run.catch(() => {}) });
	await run;
}

function toldOfFollowUps(userId: string) {
	return userSetting(userId).followUpsToldAt !== undefined;
}

/**
 * Tell someone, once ever, that their next messages here are read for a
 * while after an answer, and how to say no. Only where that is so; if it
 * cannot be posted, they are told next time, and nothing is read until then.
 */
async function tellOfFollowUps(client: CustomClient, message: Message<true>, channel: SendableChannels, language: Language) {
	const { id } = message.author;
	const setting = readSetting();
	const seconds = setting.MENTION_FOLLOW_UP_SECONDS ?? FOLLOW_UP_SECONDS;
	if (toldOfFollowUps(id) || !seconds || !setting.VOICE_INTENT_MODEL_URL || !canReadNames(client)) return;
	if (serverValue(message.guildId, "mentionByName") !== true || !allows(id, "voiceMemory")) return;
	const content = languageText("mention_follow_ups", language, { user: `<@${id}>`, seconds });
	const sent = await channel.send({ content, ...QUIET }).catch(() => null);
	if (sent) setUserSetting(id, { followUpsToldAt: Date.now() });
}

async function handle(
	client: CustomClient,
	lookup: Lookup,
	message: Message<true>,
	member: GuildMember,
	channel: SendableChannels,
	text: string,
	heard: Heard,
): Promise<ChatOutcome> {
	const lang = typedLanguage(text);
	const { voiceOutputLanguage: answerIn } = userSetting(member.id);
	// Untagged: no typing until it is known to be for the bot.
	if (heard === "tagged") await channel.sendTyping().catch(() => {});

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
		// As a typed command would, it acts on the bot in their voice channel
		return await withVoiceScope(scopeOf({ guildId: message.guildId, member }), () =>
			answer(client, lookup, message, member, channel, text, heard, stream, onSpoken),
		);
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
	heard: Heard,
	stream: ReplyStream<Message>,
	onSpoken: (said: string) => void,
): Promise<ChatOutcome> {
	const { guildId } = message;
	const key = `${guildId}:${channel.id}:${member.id}`;
	const lang = typedLanguage(text);
	const { voiceOutputLanguage: answerIn, voiceLanguages } = userSetting(member.id);
	// A plain phrase ("skip") is not enough to tell an untagged message was for the bot.
	let read: IntentReading | null = heard !== "tagged" ? null : quickIntent(text, lang, lookup, answerIn);
	let chat: string | null = null;
	if (!read) {
		const voiceChannel = member.voice.channelId;
		const helper = voiceChannel ? helperConnectionIn(guildId, voiceChannel) : undefined;
		const [state, fetched, replied] = await Promise.all([
			playbackState(client, guildId, { key: helper?.key }),
			// Untagged chatter does not show the model what others wrote.
			heard === "followUp" ? null : recentChat(message),
			repliedMessage(message),
		]);
		chat = fetched;
		read = await readIntent(text, lang, lookup, readSetting(), {
			context: describePlayback(state),
			// Follow-ups only for those who allow them (privacy: voiceMemory)
			history: allows(member.id, "voiceMemory") ? memory.recall(key) : [],
			answerIn,
			speaks: voiceLanguages,
			typed: true,
			chat: chat ?? undefined,
			replied: replied ?? undefined,
			named: heard === "name",
			followUp: heard === "followUp",
			onSpoken,
		});
	}
	// Without the model nothing decides it was for the bot.
	if (heard !== "tagged" && read.by !== "model") {
		const how = heard === "name" ? "named the bot" : "wrote on after the bot's answer";
		log.info(`${member.user.tag} ${how}, but the command model did not answer, so nothing was done`, { guild: guildId });
		return "nothing";
	}
	const { intents, by, turns, reactions = [] } = read;
	// Only words that come first stay where they were being shown.
	const streamed = intents[0] && isSpoken(intents[0]) ? intents[0] : null;
	if (!streamed) await stream.cancel();
	// The model's emoji, before anything else it does: it may be all it does.
	for (const emoji of reactions) await message.react(emoji).catch(() => {});
	// A follow-up that was not for the bot is not kept as something asked of it.
	const forBot = heard !== "followUp" || intents.length > 0 || reactions.length > 0;
	if (forBot && by !== "fallback" && allows(member.id, "voiceMemory")) memory.remember(key, [{ role: "user", content: text }, ...(turns ?? [])]);
	const language = intents[0]?.language ?? recogniserLanguage(lang) ?? Language.English;

	if (!intents.length) {
		if (reactions.length) {
			log.debug(`Reacted ${reactions.join("")} to ${member.user.tag}'s message`, { guild: guildId });
			return "reacted";
		}
		if (heard === "followUp") {
			log.debug(`${member.user.tag} wrote on after the bot's answer, but not to it`, { guild: guildId });
			return "nothing";
		}
		log.info(`${member.user.tag} ${heard === "name" ? "named" : "mentioned"} the bot without asking for a command`, { guild: guildId });
		// A reply to one of its messages that asks nothing ("lol") is chatter,
		// not a request: only someone who named the bot is told what it does.
		if (!new RegExp(`<@!?${message.client.user.id}>`).test(message.content)) return "nothing";
		await message
			.reply({ content: languageText("mention_unmatched", language, { bot: `<@${message.client.user.id}>` }), ...QUIET })
			.catch(() => {});
		return "answered";
	}
	log.info(`${member.user.tag} asked in chat for ${intents.map((intent) => intent.command).join(", ")} (read by the ${by})`, { guild: guildId });

	// Plain answers held back for the model to put in its own words; only
	// when it read the request, as it is answering now.
	const natural = by === "model" && readSetting().MENTION_NATURAL_REPLIES !== false;
	const outcomes: Outcome[] = [];
	const held: Held[] = [];
	/** What the model already wrote back, so the reply does not repeat it. */
	const said: string[] = [];
	const writeBack = () =>
		naturalAnswer(message, member, text, outcomes, held, said, intents[0]?.language ?? language, chat);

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
			said.push(intent.text);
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
			await writeBack();
			await reply(languageText("mention_not_allowed", intent.language, { command: name }));
			return "answered";
		}
		// Turned off for them (lib/moderation.ts)
		const off = commandOff(guildId, member.id, intent.command, member);
		if (off) {
			await writeBack();
			await reply(commandOffText(off, intent.command, intent.language));
			return "answered";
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
		const interaction = voiceInteraction(member, channel, intent, { message: waiting, typed: true, hold: natural });
		try {
			await command.execute({ interaction, client, language: intent.language });
			const kept = heldReplies(interaction);
			if (kept?.texts.length) {
				outcomes.push({ command: commandLine(interaction, name), said: kept.texts });
				held.push(kept);
			} else {
				// One that deferred and never answered leaves no loading emoji.
				await abandonReply(interaction);
			}
		} catch (error) {
			// What came after it may have counted on it.
			log.error(`Chat command ${intent.command} failed; not doing the rest`, { guild: guildId, error });
			// A deferred reply still spinning stops: nothing will replace it.
			await abandonReply(interaction);
			const kept = heldReplies(interaction);
			if (kept?.texts.length) {
				outcomes.push({ command: commandLine(interaction, name), said: kept.texts, failed: true });
				held.push(kept);
			}
			await writeBack();
			await channel.send({ content: languageText("error", intent.language), ...QUIET }).catch(() => {});
			return "answered";
		} finally {
			// A command that never answered leaves nothing behind.
			if (waiting && !interaction.replied) await waiting.delete().catch(() => {});
		}
	}
	await writeBack();
	return "answered";
}

/** The command as shown in its heading, such as "/play lofi". */
function commandLine(interaction: object, fallback: string) {
	return (interaction as { commandLine?: string }).commandLine ?? fallback;
}

/**
 * The commands' held answers, put in the model's own words in one reply
 * (`naturalReply.ts`), in the first message still waiting on an answer, or
 * a new reply. Any other waiting messages go. When the model has nothing to
 * say, each held answer is posted as it would have been without holding it.
 */
async function naturalAnswer(
	message: Message<true>,
	member: GuildMember,
	request: string,
	outcomes: Outcome[],
	held: Held[],
	said: string[],
	language: Language,
	chat: string | null,
) {
	if (!held.length) return;
	const kept = held.splice(0);
	const ran = outcomes.splice(0);
	const written = replyFrom(
		await writeWithModel(replyPrompt({ request, outcomes: ran, language, said, chat })),
	);
	if (!written) {
		for (const each of kept) await each.release().catch((error) => log.error("Could not post a chat command's answer", { guild: message.guildId, error }));
		return;
	}
	log.debug(`Answered ${member.user.tag}'s mention in the model's own words`, { guild: message.guildId });
	const content = languageText("mention_ran", language, {
		user: `<@${member.id}>`,
		command: ran.map((outcome) => escapeMarkdown(outcome.command)).join(" · "),
		answer: escapeMarkdown(written),
	});
	const placeholders = kept.flatMap((each) => (each.placeholder ? [each.placeholder] : []));
	const [target, ...rest] = [...new Set(placeholders)];
	const payload = { content, ...QUIET };
	const edited = target ? await target.edit(payload).catch(() => null) : null;
	if (!edited) {
		const posted = await message.reply(payload).catch(() => null);
		// Neither way worked: the fixed answers, rather than nothing at all
		if (!posted) {
			for (const each of kept) await each.release().catch((error) => log.error("Could not post a chat command's answer", { guild: message.guildId, error }));
			return;
		}
		if (target) rest.push(target);
	}
	for (const other of rest) await other.delete().catch(() => {});
}

/** The model's words to `member`, as shown in the chat: plain text, no links. */
function answerText(member: GuildMember, said: string, language: Language) {
	return languageText("mention_answer", language, { user: `<@${member.id}>`, answer: escapeMarkdown(withoutLinks(said)) });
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
	return chatContext(
		fetched.map((each) => chatMessage(each, me.id)),
		chatView(message),
	);
}

/**
 * The bot's own message that `message` replies to, as the model is shown it,
 * or null: when it replies to none of them, the owner turned chat context
 * off, or it was an answer to someone who does not let theirs be used.
 */
async function repliedMessage(message: Message<true>): Promise<string | null> {
	const me = message.client.user;
	const id = message.reference?.messageId;
	if (!id || message.mentions.repliedUser?.id !== me.id) return null;
	if (readSetting().MENTION_CHAT_CONTEXT === false) return null;
	// Asked of Discord, not the cache: only then does it say whom it answered.
	const target = await message.channel.messages.fetch({ message: id, force: true, cache: false }).catch(() => null);
	if (!target) return null;
	return repliedTo(chatMessage(target, me.id), target.mentions.repliedUser?.id, chatView(message));
}

/** How {@link chatContext} names the bot, and whom it may show. */
function chatView(message: Message<true>) {
	const me = message.client.user;
	return {
		botId: me.id,
		botName: message.guild.members.me?.displayName ?? me.username,
		allows: (userId: string) => allows(userId, "chatContext"),
	};
}

/** What the chat lines need of a Discord message. */
function chatMessage(each: Message<true>, botId: string): ChatMessage {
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
		fromBot: each.author.id === botId,
		ignored: each.author.id !== botId && (each.author.bot || !!each.webhookId || each.system),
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
}

/**
 * Say at start why hearing the bot's name in plain messages cannot work,
 * since a message it cannot read gets no answer and leaves no other trace.
 * Each server has its own switch (mentionByName); MENTION_BY_NAME is only the
 * default for those that never chose.
 */
function warnByName(client: CustomClient) {
	const setting = readSetting();
	const wanted = setting.MENTION_BY_NAME as unknown;
	if (wanted !== undefined && wanted !== false && wanted !== true) {
		log.warn(`MENTION_BY_NAME is ${JSON.stringify(wanted)}; it must be true or false (not in quotes)`);
	}
	if (wanted !== false && !setting.VOICE_INTENT_MODEL_URL) {
		log.warn("VOICE_INTENT_MODEL_URL is not set: only the model can tell a plain message naming the bot is for it, so none are answered (tagging still works)");
	}
	// enableContentIntent already said why the intent is missing
}
