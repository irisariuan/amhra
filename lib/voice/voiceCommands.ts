import { loadingEmoji } from "../loadingEmoji";
import { serverValue } from "../serverSetting";
import {
	escapeMarkdown,
	type Guild,
	type GuildMember,
	type Message,
	type SendableChannels,
	type SlashCommandBuilder,
	type VoiceState,
} from "discord.js";
import type { CustomClient } from "../custom";
import { type Command, Language } from "../interaction";
import { languageText, languageVariants, parseLocale } from "../language";
import { dcb, globalApp } from "../misc";
import { allows } from "../privacyChoices";
import { forgetMentionMemory } from "../mention/mentionMemory";
import { readSetting } from "../setting";
import { recordUsage } from "../usageHistory";
import { userSetting } from "../userSetting";
import { announcement, foundAnnouncement, prepared, spokenReply } from "./announce";
import { type Heard, isSpoken, quickIntent, readIntent, REQUEST_INPUT, type SpokenReply } from "./intentModel";
import { startIntentServer } from "./intentServer";
import { getNativeConnection } from "./native";
import { type SidecarEvent, sidecar } from "./sidecar";
import { type TranscriptStage, TranscriptStatus } from "./transcriptStatus";
import { describePlayback, playbackState } from "./voiceContext";
import { abandonReply, voiceInteraction } from "./voiceInteraction";
import { REMEMBER_FOR_MS, VoiceMemory } from "./voiceMemory";
import { syncClipConsent } from "./wakeClips";
import {
	collectsWakeClips,
	guildListens,
	heardAs,
	pinnedLanguage,
	recogniserTakesLanguage,
	speaksAnswers,
	speaksIt,
	type VoiceLanguage,
} from "./voiceSetting";

/**
 * Turns what the sidecar heard after the wake word into the bot's own
 * commands, and tells people they are being listened to.
 *
 * A heard command runs the same slash command handler a typed one would, with
 * an interaction that answers in the channel instead of to a click. So every
 * check stays the one the handler already makes — same voice channel, nothing
 * playing, the skip vote — and a voice command can do nothing a typed one
 * could not.
 */

/** A notice repeated sooner than this in the same channel is noise. */
const NOTICE_EVERY_MS = 60 * 60 * 1000;
/** Members who join within this of each other are told in one message. */
const NEWCOMER_BATCH_MS = 3_000;
/** And newcomers are told at most this often per guild. */
const NEWCOMER_EVERY_MS = 5 * 60 * 1000;
/** A "didn't catch that" is cleared away after this. */
const NOTHING_HEARD_FOR_MS = 15_000;
/** Hearing a command again is one recognition; past this it is not coming. */
const HEAR_AGAIN_WITHIN_MS = 5_000;

type Lookup = (name: string) => Command<SlashCommandBuilder> | undefined;

let bound: CustomClient | null = null;

/**
 * Route utterances into commands and announce listening. Idempotent; call it
 * with the sidecar bound, before login.
 */
export function bindVoiceCommands(client: CustomClient, lookup: Lookup) {
	if (bound === client) return;
	bound = client;
	const bus = sidecar();
	startIntentServer();

	bus.on("utterance", (payload: Extract<SidecarEvent, { type: "utterance" }>) => {
		onUtterance(client, lookup, payload).catch((error) =>
			globalApp.err("Voice command failed", error),
		);
	});
	bus.on("woke", (payload: Extract<SidecarEvent, { type: "woke" }>) => {
		onWoke(client, payload).catch((error) =>
			globalApp.err("Voice transcript failed", error),
		);
	});
	bus.on("captured", ({ guildId, userId }: Extract<SidecarEvent, { type: "captured" }>) => {
		listening.get(listeningKey(guildId, userId))?.set("transcribing");
	});
	bus.on("partial", ({ guildId, userId, text }: Extract<SidecarEvent, { type: "partial" }>) => {
		listening.get(listeningKey(guildId, userId))?.heard(saidLine(text));
	});
	bus.on("retranscribed", ({ guildId, userId, text, lang }: Extract<SidecarEvent, { type: "retranscribed" }>) => {
		hearingAgain.get(listeningKey(guildId, userId))?.(text === null ? null : { text, lang });
	});
	bus.on("nothingHeard", (payload: Extract<SidecarEvent, { type: "nothingHeard" }>) => {
		onNothingHeard(client, payload).catch((error) =>
			globalApp.err("Voice transcript failed", error),
		);
	});

	// Every new voice session in a guild that listens says so in the channel.
	bus.on("ready", (payload: { guildId: string }) => {
		if (!guildListens(payload.guildId)) return;
		const channelId = getNativeConnection(payload.guildId)?.channelId;
		const channel = channelId ? client.channels.cache.get(channelId) : null;
		if (channel?.isVoiceBased()) {
			announceListening(channel.guild, channel.id).catch(() => {});
		}
	});

	// The phrases always said the same are made ready once per sidecar, so
	// saying them never waits on the speech model.
	const prepare = () => {
		if (speaksAnswers()) bus.send({ type: "prepareSpeech", phrases: prepared() });
	};
	bus.on("hello", prepare);
	if (bus.running) prepare();

	// Whose wake clips to keep: a new sidecar keeps nobody's until told.
	bus.on("hello", syncClipConsent);
	bus.on("retired", syncClipConsent);
	if (bus.running) syncClipConsent();

	client.on("voiceStateUpdate", (before, after) => newcomer(before, after));
}

/**
 * Status lines for people who asked to see what was heard, posted on the wake
 * and moved on through transcribing and the model generating until the answer
 * replaces them (see transcriptStatus.ts). Keyed by guild and user; each holds
 * the promise of its message, as the words can come back before the post has.
 */
const listening = new Map<string, TranscriptStatus<Message>>();

/** A stage's wordings, for someone in a guild. */
function stageWordings(guild: Guild, userId: string) {
	const keys: Record<TranscriptStage, string> = {
		listening: "voice_transcript_listening",
		transcribing: "voice_transcript_transcribing",
		generating: "voice_transcript_generating",
	};
	// One loading emoji for the whole wait, after each wording
	const working = loadingEmoji("");
	return (stage: TranscriptStage, settled = false) =>
		languageVariants(keys[stage], guildLanguage(guild), { user: `<@${userId}>` }).map((wording) =>
			working && !settled ? `${wording} ${working}` : wording,
		);
}

function listeningKey(guildId: string, userId: string) {
	return `${guildId}:${userId}`;
}

/** Their words so far, as they go under a status line. */
function saidLine(text: string) {
	return `-# “${escapeMarkdown(text)}”`;
}

/** Who is waiting on their command being heard again. */
const hearingAgain = new Map<string, (heard: Heard | null) => void>();

/** Have the sidecar hear their last command again, in `language`. */
function hearAgain(guildId: string, userId: string, language: VoiceLanguage) {
	const key = listeningKey(guildId, userId);
	return new Promise<Heard | null>((resolve) => {
		const done = (heard: Heard | null) => {
			clearTimeout(timer);
			hearingAgain.delete(key);
			resolve(heard);
		};
		const timer = setTimeout(() => done(null), HEAR_AGAIN_WITHIN_MS);
		hearingAgain.set(key, done);
		sidecar().send({ type: "retranscribe", guildId, userId, language });
	});
}

/** The member who spoke, if they are someone the bot answers. */
async function speaker(client: CustomClient, guildId: string, userId: string) {
	// The sidecar should not have heard a guild that turned this off, but the
	// switch is checked here too: a `setListen` may still be in flight.
	const passOver = (why: string) => {
		dcb.log(`(Guild ID: ${guildId}) Not answering ${userId}'s voice: ${why}`);
		return null;
	};
	if (!guildListens(guildId)) return passOver("voice commands are off here");
	if (readSetting().BANNED_IDS?.includes(userId)) return passOver("banned");
	const guild = client.guilds.cache.get(guildId);
	if (!guild) return passOver("guild not cached");
	const member = await guild.members.fetch(userId).catch(() => null);
	if (!member) return passOver("member not found");
	if (member.user.bot) return passOver("a bot");
	if (!member.voice.channel) return passOver("not in a voice channel");
	return { guild, member };
}

/** Say a voice answer could not be posted, rather than leave it unexplained. */
function postFailed(guildId: string, what: string, channel: { id: string } | null) {
	return (error: unknown) => {
		globalApp.warn(
			`(Guild ID: ${guildId}) Could not post the voice ${what} in ${channel?.id ?? "no channel"}: ${error}`,
		);
		return null;
	};
}

async function onWoke(
	client: CustomClient,
	{ guildId, userId }: Extract<SidecarEvent, { type: "woke" }>,
) {
	// Each time, as a sidecar that restarted has forgotten: it is in time, since
	// what they say cannot end for half a second yet.
	sidecar().send({ type: "setMemberLanguage", userId, language: pinnedLanguage(userSetting(userId).voiceLanguages) });
	if (!userSetting(userId).showTranscript) {
		dcb.log(`(Guild ID: ${guildId}) No transcript for ${userId}: /transcript is off for them`);
		return;
	}
	const key = listeningKey(guildId, userId);
	// One from an earlier wake that never got an answer stays, settled.
	void dropListening(guildId, userId);
	const guild = client.guilds.cache.get(guildId);
	if (!guild) return;
	const wordings = stageWordings(guild, userId);
	const post = (async () => {
		const found = await speaker(client, guildId, userId);
		if (!found) return null;
		const channel = replyChannel(client, found.guild, found.member);
		if (!channel) {
			globalApp.warn(`(Guild ID: ${guildId}) Nowhere to post a voice transcript`);
			return null;
		}
		// Only theirs, and only now: nobody else's words are taken down early.
		sidecar().send({ type: "streamTranscript", guildId, userId });
		return channel
			.send({ content: wordings("listening")[0] ?? "", allowedMentions: { parse: [] } })
			.catch(postFailed(guildId, "transcript", channel));
	})();
	const gaveUp = languageText("voice_transcript_gave_up", guildLanguage(guild));
	listening.set(key, new TranscriptStatus(post, "listening", wordings, undefined, gaveUp));
}

/**
 * The wake's status line, if one was posted, no longer changing, for the
 * answer to replace.
 */
function takeListening(guildId: string, userId: string) {
	const key = listeningKey(guildId, userId);
	const status = listening.get(key);
	listening.delete(key);
	return status?.finish() ?? Promise.resolve(null);
}

/** The wake's status line, if one was posted, left settled: nothing will replace it. */
async function dropListening(guildId: string, userId: string) {
	const key = listeningKey(guildId, userId);
	const status = listening.get(key);
	listening.delete(key);
	await status?.settle();
}

/** What each member said to the bot lately, and its answers. */
const memory = new VoiceMemory(() => readSetting().VOICE_MEMORY_MS ?? REMEMBER_FOR_MS);

/**
 * Forget what they said lately, in every guild: they turned follow-ups off.
 * What they typed to the bot goes too, as the choice covers both.
 */
export function forgetVoiceMemory(userId: string) {
	memory.forgetWhere((key) => key.endsWith(`:${userId}`));
	forgetMentionMemory(userId);
}

/** Stop the waiting sound for them: the bot has done what it will. */
function settle(guildId: string, userId: string) {
	sidecar().send({ type: "settle", guildId, userId });
}

async function onNothingHeard(
	client: CustomClient,
	{ guildId, userId }: Extract<SidecarEvent, { type: "nothingHeard" }>,
) {
	const message = await takeListening(guildId, userId);
	if (!message) return;
	const guild = client.guilds.cache.get(guildId);
	await message
		.edit({
			content: languageText(
				"voice_transcript_nothing",
				guild ? guildLanguage(guild) : Language.English,
				{ user: `<@${userId}>` },
			),
			allowedMentions: { parse: [] },
		})
		.catch(() => {});
	setTimeout(() => message.delete().catch(() => {}), NOTHING_HEARD_FOR_MS).unref?.();
}

async function onUtterance(
	client: CustomClient,
	lookup: Lookup,
	{ guildId, userId, text, lang }: Extract<SidecarEvent, { type: "utterance" }>,
) {
	// The sidecar plays the waiting sound until it is answered for them; any
	// way this ends without having said something to them has to say so.
	let answered = false;
	try {
		answered = await handleUtterance(client, lookup, { guildId, userId, text, lang });
	} finally {
		if (!answered) settle(guildId, userId);
	}
}

/** Act on what they said. True if what was sent to be said answers them. */
async function handleUtterance(
	client: CustomClient,
	lookup: Lookup,
	{ guildId, userId, ...said }: Pick<Extract<SidecarEvent, { type: "utterance" }>, "guildId" | "userId" | "text" | "lang">,
): Promise<boolean> {
	const key = listeningKey(guildId, userId);
	let { text } = said;
	const { voiceLanguages, voiceOutputLanguage: answerIn } = userSetting(userId);
	let lang = heardAs(said.lang, voiceLanguages);
	const found = await speaker(client, guildId, userId);
	if (!found) {
		await dropListening(guildId, userId);
		return false;
	}
	const { guild, member } = found;
	const showTranscript = userSetting(userId).showTranscript === true;

	// Said plainly, it runs now: no model, no reading of the bot's state. Unless
	// it is in a language they do not speak: that is for the model to look at.
	let read = speaksIt(lang, voiceLanguages) ? quickIntent(text, lang, lookup, answerIn) : null;
	if (!read) {
		const status = listening.get(key);
		status?.heard(saidLine(text));
		status?.set("generating");
		try {
			const context = describePlayback(await playbackState(client, guildId));
			read = await readIntent(text, lang, lookup, readSetting(), {
				context,
				history: allows(userId, "voiceMemory") ? memory.recall(key) : [],
				answerIn,
				speaks: voiceLanguages,
				retranscribe: recogniserTakesLanguage()
					? async (language) => {
							status?.set("transcribing");
							const heard = await hearAgain(guildId, userId, language);
							if (heard) status?.heard(saidLine(heard.text));
							status?.set("generating");
							return heard;
						}
					: undefined,
			});
		} catch (error) {
			// Or the status line rotates on with nothing to replace it. Only
			// this wake's: a newer wake meanwhile settled it and has its own.
			if (listening.get(key) === status) await dropListening(guildId, userId);
			throw error;
		}
	}
	// Nothing made of it, by a model that did not answer or did not know the
	// words: a command said plainly is still one, in whatever language it was
	// heard as. Tried last here, since a language they do not speak is first
	// the model's to look at.
	if (!read.intents.length) {
		const plainly = quickIntent(read.heard?.text ?? text, read.heard?.lang ?? lang, lookup, answerIn);
		if (plainly) read = { ...plainly, ...(read.heard ? { heard: read.heard } : {}) };
	}
	const { intents, by, turns, heard: heardAgain } = read;
	const firstText = text;
	if (heardAgain) {
		text = heardAgain.text;
		lang = heardAgain.lang ?? lang;
	}
	// Labels the wake clip this followed, if the sidecar saved one: a name
	// followed by a command is very likely the name.
	sidecar().send({ type: "understood", guildId, userId, command: intents.length > 0 });
	const waitingStatus = listening.get(key);
	const waiting = await takeListening(guildId, userId);
	// Not the fallback's: it has no answer to carry on from.
	// And only for someone who lets it remember them.
	if (by !== "fallback" && allows(userId, "voiceMemory")) {
		memory.remember(key, [{ role: "user", content: firstText }, ...(turns ?? [])]);
	}
	// What was said stays out of the log, as it does in the sidecar's, unless
	// the owner is tuning the matching and asked for it, and the speaker
	// allowed it.
	const heard = readSetting().VOICE_LOG_TRANSCRIPTS && allows(userId, "transcriptLogs")
		? `: [${lang ?? "?"}] ${JSON.stringify(text)} (read by the ${by})`
		: "";
	const channel = replyChannel(client, guild, member);
	// Which of Mandarin and Cantonese to answer in comes from this.
	const answerLang = answerIn ?? lang;

	if (!intents.length) {
		dcb.log(`(Guild ID: ${guildId}) Heard the name, then no command${heard}`);
		if (showTranscript) {
			const content = languageText("voice_transcript_unmatched", guildLanguage(guild), {
				user: `<@${userId}>`,
				text: escapeMarkdown(text),
			});
			const answer = { content, allowedMentions: { parse: [] } };
			if (waiting) await waiting.edit(answer).catch(postFailed(guildId, "transcript", waiting.channel));
			else await channel?.send(answer).catch(postFailed(guildId, "transcript", channel));
		} else if (waiting) {
			// /transcript was turned off after the wake: its line stays, settled
			await waitingStatus?.settle();
		}
		return false;
	}

	dcb.log(
		`(Guild ID: ${guildId}) ${member.user.tag} said voice command ${intents.map((intent) => intent.command).join(", ")}${heard}`,
	);
	for (const intent of intents) recordUsage(userId, { kind: "voice", name: intent.command, guildId });
	const speaks = speaksAnswers() && userSetting(userId).spokenAnswers !== false;
	let answered = false;
	const say = (phrase: { text: string; language: string | null }) => {
		answered = true;
		sidecar().send({ type: "speak", guildId, ...phrase, userId, listen: false });
	};
	// The "listening…" posted on the wake, and their words, go with the first
	// answer written; the rest answer under their own headings.
	let message = waiting;
	let transcript = showTranscript ? text : undefined;

	// One after another, each finished before the next starts, so a later one
	// acts on what the earlier ones did.
	for (const [index, intent] of intents.entries()) {
		const last = index === intents.length - 1;
		if (isSpoken(intent)) {
			// Only a question at the end is listened back to: the bot has more
			// to do after one in the middle.
			const spoken = await speakBack(guildId, userId, intent, {
				channel,
				waiting: message,
				transcript,
				lang: answerLang,
				listen: last && intent.command === REQUEST_INPUT,
			});
			answered ||= spoken;
			message = null;
			transcript = undefined;
			continue;
		}
		const command = lookup(intent.command);
		if (!command) continue;
		if (!channel) {
			globalApp.warn(`(Guild ID: ${guildId}) Nowhere to answer a voice command`);
			if (message) await waitingStatus?.settle();
			return answered;
		}
		// Said as it starts, not once it is done: "Leaving the channel" after
		// leaving would never be heard. A command that is then refused says
		// why in the chat. Play is said once its search has found something.
		const said = speaks ? announcement(intent, answerLang) : null;
		if (said) say(said);
		const interaction = voiceInteraction(member, channel, intent, {
			message,
			transcript,
			onFound: speaks ? (found) => say(foundAnnouncement(found, intent.language, answerLang)) : undefined,
		});
		try {
			await command.execute({
				interaction,
				client,
				language: intent.language,
			});
		} catch (error) {
			// What came after it may have counted on it.
			globalApp.err(`Voice command ${intent.command} failed; not doing the rest`, error);
			// Nothing will replace a loading emoji it left up.
			if (await abandonReply(interaction) && message) await waitingStatus?.settle();
			return answered;
		}
		// One that deferred and never answered leaves no loading emoji either,
		// nor a wake line it never used.
		if (await abandonReply(interaction) && message) await waitingStatus?.settle();
		message = null;
		transcript = undefined;
	}
	// Every command was unknown: the status line was never used.
	if (message) await waitingStatus?.settle();
	return answered;
}

/**
 * Answer them aloud with what the model said, whatever they chose about
 * hearing what their commands do: they asked a question. It is also written
 * where the bot answers. Then, if it could be said and `listen` asks, listen
 * to them again; their reply is read with what was said before it.
 */
async function speakBack(
	guildId: string,
	userId: string,
	reply: SpokenReply,
	{
		channel,
		waiting,
		transcript,
		lang,
		listen,
	}: {
		channel: SendableChannels | null;
		waiting: Message | null;
		transcript?: string;
		lang: string | null;
		/** Listen to them again after it. */
		listen: boolean;
	},
): Promise<boolean> {
	const content = transcript
		? languageText("voice_answer_transcript", reply.language, {
				user: `<@${userId}>`,
				text: escapeMarkdown(transcript),
				answer: escapeMarkdown(reply.text),
			})
		: languageText("voice_answer", reply.language, {
				user: `<@${userId}>`,
				answer: escapeMarkdown(reply.text),
			});
	const message = { content, allowedMentions: { parse: [] } };
	if (waiting) await waiting.edit(message).catch(postFailed(guildId, "answer", waiting.channel));
	else await channel?.send(message).catch(postFailed(guildId, "answer", channel));

	// Without speech nothing is said, so nothing is listened for after it.
	if (!speaksAnswers()) return false;
	sidecar().send({
		type: "speak",
		guildId,
		...spokenReply(reply.text, reply.language, lang),
		userId,
		listen,
	});
	return true;
}

/**
 * Where a heard command answers: wherever the player already talks, or else
 * the voice channel's own chat, which everyone in the call can see.
 */
function replyChannel(client: CustomClient, guild: Guild, member: GuildMember) {
	const playerChannel = client.player.get(guild.id)?.channel;
	if (playerChannel?.isSendable()) return playerChannel;
	const voice = member.voice.channel;
	return voice?.isSendable() ? voice : null;
}

const announced = new Map<string, { channelId: string; at: number }>();

/**
 * Say in the voice channel's chat that the bot is listening for its name.
 * `force` says it again even if it was said there recently, for a guild that
 * has just turned it on.
 */
export async function announceListening(guild: Guild, channelId: string, force = false) {
	const last = announced.get(guild.id);
	if (
		!force &&
		last?.channelId === channelId &&
		Date.now() - last.at < NOTICE_EVERY_MS
	) {
		return;
	}
	const channel = guild.channels.cache.get(channelId);
	if (!channel?.isSendable()) return;
	announced.set(guild.id, { channelId, at: Date.now() });
	await channel.send({
		content: languageText(
			collectsWakeClips() ? "voice_listening_notice_clips" : "voice_listening_notice",
			guildLanguage(guild),
		),
		allowedMentions: { parse: [] },
	});
}

const newcomers = new Map<string, { members: Set<string>; timer: ReturnType<typeof setTimeout> }>();
const toldNewcomers = new Map<string, number>();

/** Someone joined the channel the bot listens in: tell them, in batches. */
function newcomer(before: VoiceState, after: VoiceState) {
	const guildId = after.guild.id;
	if (!after.channelId || before.channelId === after.channelId) return;
	if (after.member?.user.bot) return;
	if (getNativeConnection(guildId)?.channelId !== after.channelId) return;
	if (!guildListens(guildId)) return;
	if (Date.now() - (toldNewcomers.get(guildId) ?? 0) < NEWCOMER_EVERY_MS) return;

	const pending = newcomers.get(guildId);
	if (pending) {
		pending.members.add(after.id);
		return;
	}
	const members = new Set([after.id]);
	const channelId = after.channelId;
	const timer = setTimeout(() => {
		newcomers.delete(guildId);
		const channel = after.guild.channels.cache.get(channelId);
		if (!channel?.isSendable()) return;
		toldNewcomers.set(guildId, Date.now());
		channel
			.send({
				content: languageText(
					// Say clips are kept, as the first notice does: newcomers never saw it.
					collectsWakeClips() ? "voice_listening_newcomer_clips" : "voice_listening_newcomer",
					guildLanguage(after.guild),
					{
						users: [...members].map((id) => `<@${id}>`).join(", "),
					},
				),
				allowedMentions: { parse: [] },
			})
			.catch(() => {});
	}, NEWCOMER_BATCH_MS);
	timer.unref?.();
	newcomers.set(guildId, { members, timer });
}

/** Notices go to everyone, so they are in the guild's language. */
export function guildLanguage(guild: Guild) {
	// What the server chose beats what Discord has for it.
	const chosen = serverValue(guild.id, "language");
	if (chosen) return chosen as Language;
	const language = parseLocale(guild.preferredLocale);
	return language === Language.Unsupported ? Language.English : language;
}

/**
 * Turn listening on or off for a guild the bot may already be in a call in.
 * The sidecar applies it to the live call at once.
 */
export function applyGuildListening(guild: Guild, listen: boolean) {
	const connection = getNativeConnection(guild.id);
	if (!connection) return;
	sidecar().send({ type: "setListen", guildId: guild.id, listen });
	if (listen) announceListening(guild, connection.channelId, true).catch(() => {});
}
