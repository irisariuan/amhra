import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Collection, GatewayIntentBits, IntentsBitField, PermissionsBitField, SlashCommandBuilder } from "discord.js";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChatMessage, MAX_REPLIED_CHARS, repliedTo } from "../lib/mention/chatContext";
import { FollowUps, forSomeoneElse } from "../lib/mention/followUps";
import { bindMentionCommands } from "../lib/mention/mentionCommands";
import { mentionMemory } from "../lib/mention/mentionMemory";
import { provideSetting, readSetting } from "../lib/setting";
import { setUserSetting, useUserSettingFile } from "../lib/userSetting";
import { intentPrompt } from "../lib/voice/intentModel";

/**
 * Replies to the bot's messages, and what someone writes just after the bot
 * answered them: what the model is shown, and what is left alone.
 */

describe("who the bot is in a chat with", () => {
	test("from its answer, for a while, and longer with each answer", () => {
		const chats = new FollowUps(() => 60_000);
		expect(chats.isOpen("a", 0)).toBe(false);
		chats.after("a", "answered", 0);
		expect(chats.isOpen("a", 59_999)).toBe(true);
		expect(chats.isOpen("b", 1)).toBe(false);
		chats.after("a", "answered", 50_000);
		expect(chats.isOpen("a", 109_999)).toBe(true);
		expect(chats.isOpen("a", 110_000)).toBe(false);
	});

	test("two in a row that were not for it end it; a reaction does not count", () => {
		const chats = new FollowUps(() => 60_000);
		chats.after("a", "answered", 0);
		chats.after("a", "nothing", 1);
		chats.after("a", "answered", 2);
		chats.after("a", "nothing", 3);
		chats.after("a", "reacted", 4);
		expect(chats.isOpen("a", 5)).toBe(true);
		chats.after("a", "nothing", 6);
		expect(chats.isOpen("a", 7)).toBe(false);
	});

	test("nothing starts one but an answer, and 0 seconds is never", () => {
		const chats = new FollowUps(() => 0);
		chats.after("a", "nothing", 0);
		chats.after("a", "reacted", 0);
		chats.after("a", "answered", 0);
		expect(chats.isOpen("a", 0)).toBe(false);
	});

	test("messages plainly for someone else", () => {
		const plain = { content: "a bit louder", repliesToOther: false, tagsAnyone: false };
		expect(forSomeoneElse(plain)).toBe(false);
		expect(forSomeoneElse({ ...plain, repliesToOther: true })).toBe(true);
		expect(forSomeoneElse({ ...plain, tagsAnyone: true })).toBe(true);
		expect(forSomeoneElse({ ...plain, content: "!play lofi" })).toBe(true);
		expect(forSomeoneElse({ ...plain, content: "m!play lofi" })).toBe(true);
		expect(forSomeoneElse({ ...plain, content: "!재생 lofi" })).toBe(true);
		expect(forSomeoneElse({ ...plain, content: "...skip? 50% louder" })).toBe(false);
	});
});

describe("the message a reply is about", () => {
	const said: ChatMessage = {
		id: "1",
		authorId: "100",
		authorName: "Amhra",
		createdAt: 0,
		fromBot: true,
		ignored: false,
		content: "Now playing <@9>",
		embedText: "Hello by Adele",
		mentions: new Map([["9", "Mia"]]),
	};
	const view = { botId: "100", allows: (id: string) => id !== "9" };

	test("its words and embed, however old", () => {
		expect(repliedTo({ ...said, content: "Now playing <@8>", mentions: new Map([["8", "Mia"]]) }, undefined, view)).toBe(
			"Now playing @Mia Hello by Adele",
		);
		expect(repliedTo({ ...said, content: "a".repeat(900) }, undefined, view)).toHaveLength(MAX_REPLIED_CHARS);
	});

	test("nothing the bot said to someone who said no, or to nobody knows whom", () => {
		expect(repliedTo(said, undefined, view)).toBeNull();
		expect(repliedTo({ ...said, command: { name: "play", userId: "9", userName: "P" } }, undefined, view)).toBeNull();
		expect(repliedTo({ ...said, replyTo: "5" }, "9", view)).toBeNull();
		expect(repliedTo({ ...said, replyTo: "5" }, undefined, view)).toBeNull();
		expect(repliedTo({ ...said, content: "Skipped", replyTo: "5" }, "8", view)).not.toBeNull();
		expect(repliedTo({ ...said, fromBot: false }, undefined, view)).toBeNull();
	});

	test("the prompt holds it as quoted data, for typed requests only", () => {
		const prompt = (typed: boolean) =>
			intentPrompt(() => undefined, undefined, false, undefined, [], typed, { replied: 'A "song"' });
		expect(prompt(true)).toContain(JSON.stringify('A "song"'));
		expect(prompt(false)).not.toContain("is a reply to this earlier one");
	});
});

/** The whole way from a Discord message to what the model is asked. */
describe("messages in a channel", () => {
	const BOT = "100";
	const realFetch = globalThis.fetch;
	const before = readSetting();
	const dir = mkdtempSync(join(tmpdir(), "amhra-followups-"));
	const client = Object.assign(new EventEmitter(), {
		user: { id: BOT, username: "Amhra", tag: "Amhra#1" },
		player: new Map(),
		options: { intents: new IntentsBitField([GatewayIntentBits.MessageContent]) },
	});
	let ran: string[] = [];
	const skip = {
		data: new SlashCommandBuilder().setName("skip").setDescription("Skip"),
		execute: async ({ interaction }: { interaction: { reply(text: string): Promise<unknown> } }) => {
			ran.push("skip");
			await interaction.reply("Skipped");
		},
	};
	/** What the model was sent for each request it read: system prompt, then their words. */
	let asked: { system: string; text: string }[] = [];
	let answers: Record<string, string> = {};
	let replies: string[] = [];
	let hold: Promise<void> | undefined;
	let channelId = 0;
	/** What someone else wrote in the channel before, if anything. */
	let others = "";

	beforeAll(() => {
		useUserSettingFile(join(dir, "userSetting.json"));
		for (const id of ["1", "2", "3", "4"]) setUserSetting(id, { agreedAt: 1, followUpsToldAt: 1 });
		setUserSetting("3", { privacy: { voiceMemory: false } });
		setUserSetting("4", { followUpsToldAt: undefined });
		bindMentionCommands(client as never, (name) => (name === "skip" ? (skip as never) : undefined));
	});
	beforeEach(() => {
		channelId++;
		asked = [];
		ran = [];
		replies = [];
		answers = {};
		hold = undefined;
		provideSetting({ VOICE_INTENT_MODEL_URL: "http://127.0.0.1:9/v1", MENTION_NATURAL_REPLIES: false });
		globalThis.fetch = (async (_url: string, init: RequestInit) => {
			const { messages } = JSON.parse(String(init.body));
			const text = messages.at(-1).content;
			asked.push({ system: messages[0].content, text });
			await hold;
			return Response.json({ choices: [{ message: { content: answers[text] ?? "[]" } }] });
		}) as unknown as typeof fetch;
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
	});
	afterAll(() => {
		provideSetting(before);
		useUserSettingFile(`${process.cwd()}/data/userSetting.json`);
		rmSync(dir, { recursive: true, force: true });
	});

	let nextId = 1000;
	function send(content: string, { by = "1", replyTo, guild = "7" }: { by?: string; replyTo?: string; guild?: string } = {}) {
		const author = { id: by, username: "mia", displayName: "Mia", tag: "mia", bot: false };
		const sent = () => ({ edit: async () => {}, delete: async () => {} });
		const channel = {
			id: String(channelId),
			isSendable: () => true,
			permissionsFor: () => new PermissionsBitField(PermissionsBitField.All),
			sendTyping: async () => {},
			send: async (payload: { content: string }) => (replies.push(payload.content), sent()),
			messages: {
				fetch: async (query: { message?: string }) =>
					query.message
						? {
								id: query.message,
								author: { id: BOT, displayName: "Amhra", bot: true },
								content: "Now playing Hello by Adele",
								embeds: [],
								createdTimestamp: 0,
								mentions: { users: new Collection(), repliedUser: null },
								reactions: { cache: new Collection() },
								guild: { members: { cache: new Collection() } },
							}
						: new Collection(
								others
									? [
											[
												"900",
												{
													id: "900",
													author: { id: "2", displayName: "Ken", bot: false },
													content: others,
													embeds: [],
													createdTimestamp: Date.now(),
													mentions: { users: new Collection() },
													reactions: { cache: new Collection() },
												},
											],
										]
									: [],
							),
			},
		};
		const message = {
			id: String(nextId++),
			client,
			author,
			content,
			guildId: guild,
			channelId: channel.id,
			channel,
			guild: { members: { me: { displayName: "Amhra" } } },
			member: { id: by, guild: { id: guild }, user: author, displayName: "Mia", voice: {}, permissions: new PermissionsBitField(), roles: { cache: new Collection() } },
			inGuild: () => true,
			reference: replyTo ? { messageId: "55" } : null,
			mentions: {
				users: new Collection(content.includes(`<@${BOT}>`) ? [[BOT, {}]] : []),
				roles: new Collection(),
				everyone: false,
				repliedUser: replyTo ? { id: replyTo } : null,
			},
			react: async () => {},
			reply: async (payload: { content: string }) => (replies.push(payload.content), sent()),
		};
		client.emit("messageCreate", message);
	}
	const settle = () => Bun.sleep(40);
	const SPEAK = '{"command": "speak", "text": "Hi there"}';

	test("a reply with the ping off is read, with the message it is about", async () => {
		answers["who sings this one"] = SPEAK;
		send("who sings this one", { replyTo: BOT, guild: "11" });
		await settle();
		expect(asked).toHaveLength(1);
		expect(asked[0]?.system).toContain('"Now playing Hello by Adele"');
		expect(replies.join()).toContain("Hi there");
	});

	test("after an answer their next message is read; nobody else's is", async () => {
		answers["what is this"] = SPEAK;
		answers["next one then"] = '{"command": "skip"}';
		send("next one then", { guild: "12" });
		await settle();
		expect(asked).toHaveLength(0);
		send(`<@${BOT}> what is this`, { guild: "12" });
		await settle();
		send("next one then", { by: "2", guild: "12" });
		send("next one then", { replyTo: "2", guild: "12" });
		await settle();
		expect(asked).toHaveLength(1);
		send("next one then", { guild: "12" });
		await settle();
		expect(asked).toHaveLength(2);
		expect(asked[1]?.system).toContain("without tagging it");
		expect(ran).toEqual(["skip"]);
	});

	test("chatter gets no answer, is not remembered, and twice ends the chat", async () => {
		answers["what is this"] = SPEAK;
		send(`<@${BOT}> what is this`, { guild: "13" });
		await settle();
		const said = replies.length;
		for (const text of ["lol", "brb food", "hello again"]) {
			send(text, { guild: "13" });
			await settle();
		}
		expect(asked.map((each) => each.text)).toEqual(["what is this", "lol", "brb food"]);
		expect(replies).toHaveLength(said);
		expect(JSON.stringify(mentionMemory.recall(`13:${channelId}:1`))).not.toContain("lol");
	});

	test("one sent while the bot is still answering waits its turn", async () => {
		answers["what is this"] = SPEAK;
		answers["next one then"] = '{"command": "skip"}';
		let release = () => {};
		hold = new Promise((resolve) => {
			release = resolve;
		});
		send(`<@${BOT}> what is this`, { guild: "14" });
		await settle();
		send("next one then", { guild: "14" });
		await settle();
		expect(asked).toHaveLength(1);
		release();
		await settle();
		expect(asked).toHaveLength(2);
		expect(ran).toEqual(["skip"]);
	});

	test("chatter leaves the allowance for tags alone, and only one message waits", async () => {
		answers["what is this"] = SPEAK;
		const tag = () => send(`<@${BOT}> what is this`, { guild: "16" });
		for (const text of [null, "lol", "brb food", null, "nice", null]) {
			if (text) send(text, { guild: "16" });
			else tag();
			await settle();
		}
		expect(asked.filter((each) => each.text === "what is this")).toHaveLength(3);
		let release = () => {};
		hold = new Promise((resolve) => {
			release = resolve;
		});
		asked = [];
		tag();
		await settle();
		for (const text of ["one", "two", "three"]) send(text, { guild: "16" });
		release();
		await settle();
		expect(asked.map((each) => each.text)).toEqual(["what is this", "one"]);
	});

	test("one waiting is not read once their choice is off, or the seconds are 0", async () => {
		answers["what is this"] = SPEAK;
		for (const off of [
			() => setUserSetting("2", { privacy: { voiceMemory: false } }),
			() => provideSetting({ ...readSetting(), MENTION_FOLLOW_UP_SECONDS: 0 }),
		]) {
			setUserSetting("2", { privacy: { voiceMemory: true } });
			asked = [];
			let release = () => {};
			hold = new Promise((resolve) => {
				release = resolve;
			});
			send(`<@${BOT}> what is this`, { by: "2", guild: "17" });
			await settle();
			send("private words", { by: "2", guild: "17" });
			off();
			release();
			await settle();
			expect(asked.map((each) => each.text)).toEqual(["what is this"]);
		}
	});

	test("others' lines go to the model with a tag, not with a follow-up", async () => {
		answers["what is this"] = SPEAK;
		others = "my flat number is 12";
		send(`<@${BOT}> what is this`, { guild: "18" });
		await settle();
		send("brb food", { guild: "18" });
		await settle();
		others = "";
		expect(asked[0]?.system).toContain("my flat number is 12");
		expect(asked[1]?.system).not.toContain("my flat number is 12");
	});

	test("nobody's are read until they were told, once", async () => {
		answers["what is this"] = SPEAK;
		const from = { by: "4", guild: "19" };
		let release = () => {};
		hold = new Promise((resolve) => {
			release = resolve;
		});
		send(`<@${BOT}> what is this`, from);
		await settle();
		// Written before they were told: not read
		send("early words", from);
		release();
		await settle();
		const notices = () => replies.filter((text) => text.includes("/privacy set"));
		expect(notices()).toHaveLength(1);
		expect(notices()[0]).toContain("60 seconds");
		send("brb food", from);
		await settle();
		send(`<@${BOT}> what is this`, from);
		await settle();
		expect(notices()).toHaveLength(1);
		expect(asked.map((each) => each.text)).toEqual(["what is this", "brb food", "what is this"]);
	});

	test("not for those whose follow-ups choice is off, nor with 0 seconds", async () => {
		answers["what is this"] = SPEAK;
		send(`<@${BOT}> what is this`, { by: "3", guild: "15" });
		await settle();
		send("next one then", { by: "3", guild: "15" });
		await settle();
		expect(asked).toHaveLength(1);
		provideSetting({ ...readSetting(), MENTION_FOLLOW_UP_SECONDS: 0 });
		send(`<@${BOT}> what is this`, { guild: "15" });
		await settle();
		send("next one then", { guild: "15" });
		await settle();
		expect(asked).toHaveLength(2);
	});
});
