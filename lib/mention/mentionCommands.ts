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
import { voiceInteraction } from "../voice/voiceInteraction";
import { REMEMBER_FOR_MS, VoiceMemory } from "../voice/voiceMemory";
import { MAX_REQUEST_CHARS, mayUse, RequestLimiter, requestText, typedLanguage } from "./mentionPlan";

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
 */

type Lookup = (name: string) => Command<SlashCommandBuilder> | undefined;

/** Members' recent requests, by guild, channel and member. */
const memory = new VoiceMemory(() => readSetting().VOICE_MEMORY_MS ?? REMEMBER_FOR_MS);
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
	// @everyone and role pings are not for the bot; a reply to it is.
	if (!message.mentions.users.has(me.id) && message.mentions.repliedUser?.id !== me.id) return;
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
		await message.react("⏳").catch(() => {});
		return;
	}
	// After the limiter, so long messages cannot make the bot reply without limit
	if ([...text].length > MAX_REQUEST_CHARS) {
		await message.reply({ content: languageText("mention_too_long", language), ...QUIET }).catch(() => {});
		limiter.done(message.guildId, member.id);
		return;
	}
	try {
		await handle(client, lookup, message, member, channel, text);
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
) {
	const { guildId } = message;
	const key = `${guildId}:${channel.id}:${member.id}`;
	const lang = typedLanguage(text);
	const { voiceOutputLanguage: answerIn, voiceLanguages } = userSetting(member.id);
	await channel.sendTyping().catch(() => {});

	let read: IntentReading | null = quickIntent(text, lang, lookup, answerIn);
	if (!read) {
		const context = describePlayback(await playbackState(client, guildId));
		read = await readIntent(text, lang, lookup, readSetting(), {
			context,
			history: memory.recall(key),
			answerIn,
			speaks: voiceLanguages,
			typed: true,
		});
	}
	const { intents, by, turns } = read;
	if (by !== "fallback") memory.remember(key, [{ role: "user", content: text }, ...(turns ?? [])]);
	const language = intents[0]?.language ?? recogniserLanguage(lang) ?? Language.English;

	if (!intents.length) {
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
			const answer = escapeMarkdown(intent.text);
			await reply(languageText("mention_answer", intent.language, { user: `<@${member.id}>`, answer }));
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
		} catch (error) {
			// What came after it may have counted on it.
			globalApp.err(`Mention command ${intent.command} failed; not doing the rest`, error);
			await channel.send({ content: languageText("error", intent.language), ...QUIET }).catch(() => {});
			return;
		} finally {
			// A command that never answered leaves nothing behind.
			if (waiting && !interaction.replied) await waiting.delete().catch(() => {});
		}
	}
}
