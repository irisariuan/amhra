import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Collection } from "discord.js";
import type { CustomAudioPlayer, Resource } from "../lib/custom";
import { Locale } from "discord.js";
import { useGuildSettingFile } from "../lib/guildSetting";
import { Language } from "../lib/interaction";
import { forgetMentionMemory, mentionMemory } from "../lib/mention/mentionMemory";
import {
	applyPersonalPatch,
	fromAccountSetting,
	personalReport,
	personalStart,
} from "../lib/personalSettings";
import { privacyReport, setPrivacy } from "../lib/privacy";
import { memberLanguage } from "../lib/serverSetting";
import { replaceUserSetting, setUserSetting, userSetting, useUserSettingFile } from "../lib/userSetting";
import {
	guildHistory,
	listensOf,
	noteTrackStart,
	recordSkip,
	useHistoryFile,
} from "../lib/voice/listenHistory";

/**
 * Personal choices and helper bots. A helper plays in another voice channel
 * of the same server, so the people who hear its songs are the ones in the
 * helper's channel, not the main bot's.
 */

const dir = mkdtempSync(join(tmpdir(), "personal-"));
useHistoryFile(join(dir, "history.json"));
useUserSettingFile(join(dir, "users.json"));
useGuildSettingFile(join(dir, "guilds.json"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const MAIN_BOT = "main-bot";
const HELPER_BOT = "helper-bot";

function voiceChannel(id: string, people: string[], bots: string[]) {
	const members = new Collection<string, { user: { bot: boolean } }>();
	for (const p of people) members.set(p, { user: { bot: false } });
	for (const b of bots) members.set(b, { user: { bot: true } });
	return { id, members };
}

/** A server where the main bot sits with `inMain` and a helper with `inHelper`. */
function server(guildId: string, inMain: string[], inHelper: string[]) {
	const mainVoice = voiceChannel("vc-main", inMain, [MAIN_BOT]);
	const helperVoice = voiceChannel("vc-helper", inHelper, [HELPER_BOT]);
	const cache = new Collection<string, { voice: { channel: unknown } }>();
	cache.set(MAIN_BOT, { voice: { channel: mainVoice } });
	cache.set(HELPER_BOT, { voice: { channel: helperVoice } });
	for (const p of inMain) cache.set(p, { voice: { channel: mainVoice } });
	for (const p of inHelper) cache.set(p, { voice: { channel: helperVoice } });
	const voiceStates = new Collection<string, { channel: unknown }>();
	for (const [id, member] of cache) voiceStates.set(id, member.voice);
	const guild = {
		id: guildId,
		members: { me: cache.get(MAIN_BOT), cache },
		voiceStates: { cache: voiceStates },
	};
	// The text channel the command was typed in.
	const text = { id: "text", guild };
	return { guild, text };
}

function player(guildId: string, channel: unknown, helper: boolean) {
	return {
		guildId,
		queueId: 1,
		channel,
		helper: helper ? { botId: "h1", userId: HELPER_BOT } : null,
		voiceKey: helper ? `${guildId}/h1` : guildId,
	} as unknown as CustomAudioPlayer;
}

const song = (id: string): Resource =>
	({ url: `https://www.youtube.com/watch?v=${id}`, title: id, details: { durationInSec: 200 } }) as unknown as Resource;

describe("listen history with a helper bot", () => {
	test("the main bot's songs go to the people in the main bot's channel", () => {
		const { text } = server("g1", ["alice"], ["bob"]);
		noteTrackStart(player("g1", text, false), song("mainsong001"));
		expect(listensOf("alice").map((e) => e.id)).toContain("mainsong001");
		expect(listensOf("bob").map((e) => e.id)).not.toContain("mainsong001");
	});

	test("someone who turned listen history off is never named, with a helper either", () => {
		setUserSetting("carol", { privacy: { listenHistory: false } });
		const { text } = server("g2", ["carol"], ["carol2"]);
		noteTrackStart(player("g2", text, true), song("helpsong002"));
		expect(listensOf("carol")).toEqual([]);
	});

	test("a helper's songs go to the people in the helper's channel", () => {
		const { text } = server("g3", ["dave"], ["erin"]);
		noteTrackStart(player("g3", text, true), song("helpsong003"));
		expect(listensOf("erin").map((e) => e.id)).toContain("helpsong003");
	});

	test("a helper's songs are not put under the names of people in the main bot's channel", () => {
		const { text } = server("g4", ["frank"], ["gina"]);
		noteTrackStart(player("g4", text, true), song("helpsong004"));
		expect(listensOf("frank").map((e) => e.id)).not.toContain("helpsong004");
	});

	test("an early skip on the main bot marks the main bot's song, though a helper started one since", () => {
		const { text } = server("g5", ["hana"], ["ivan"]);
		noteTrackStart(player("g5", text, false), song("mainsong005"));
		noteTrackStart(player("g5", text, true), song("helpsong005"));
		// The main bot's song is skipped at once (lib/voice/core.ts)
		recordSkip("g5", Date.now(), "g5");
		const history = guildHistory("g5");
		expect(history.find((e) => e.id === "mainsong005")?.skipped).toBe(true);
		expect(history.find((e) => e.id === "helpsong005")?.skipped).toBeUndefined();
	});
});

describe("listen history: the helper's skip", () => {
	test("an early skip on a helper marks the helper's song, not the main bot's", () => {
		const { text } = server("g6", ["jo"], ["kim"]);
		noteTrackStart(player("g6", text, false), song("mainsong006"));
		noteTrackStart(player("g6", text, true), song("helpsong006"));
		recordSkip("g6", Date.now(), "g6/h1");
		const history = guildHistory("g6");
		expect(history.find((e) => e.id === "helpsong006")?.skipped).toBe(true);
		expect(history.find((e) => e.id === "mainsong006")?.skipped).toBeUndefined();
	});
});

describe("personal settings: one store, defaults shown as such", () => {
	test("nothing chosen: every value is the default and none is marked chosen", () => {
		const report = personalReport({});
		expect(report.chosen).toEqual([]);
		expect(report.values.startRadio).toBeNull();
		expect(report.values.language).toBeNull();
		expect(report.values.spokenAnswers).toBe(true);
		expect(report.values.showTranscript).toBe(false);
	});

	test("what was set in Discord shows as chosen", () => {
		const report = personalReport({ showTranscript: true, voiceLanguages: ["ja", "en"], voiceOutputLanguage: "ja" });
		expect(report.chosen).toEqual(["showTranscript", "voiceLanguages", "voiceOutputLanguage"]);
		expect(report.values.voiceLanguages).toEqual(["ja", "en"]);
	});

	test("a choice equal to the default is still a choice", () => {
		expect(personalReport({ spokenAnswers: true }).chosen).toEqual(["spokenAnswers"]);
	});

	test("$unset and null go back to the default; privacy is left alone", () => {
		const before = { startRadio: true, language: Language.Japanese, privacy: { listenHistory: false } };
		const next = applyPersonalPatch(before, { $unset: ["startRadio"], language: null, startLoop: false });
		expect(next).toEqual({ startLoop: false, privacy: { listenHistory: false } });
	});

	test("junk is dropped rather than saved", () => {
		const next = applyPersonalPatch({}, { voiceLanguages: ["ja", "xx", "ja"] } as never);
		expect(next.voiceLanguages).toEqual(["ja"]);
	});

	test("the old per-account row keeps only what differs from its defaults", () => {
		expect(fromAccountSetting({ autoSuggest: true, loop: false, autoSkipNonMusic: false, language: "en" })).toEqual({
			startRadio: true,
		});
		expect(fromAccountSetting({ autoSuggest: false, loop: true, autoSkipNonMusic: true, language: "ja" })).toEqual({
			startLoop: true,
			startAutoSkip: true,
			language: Language.Japanese,
		});
	});
});

describe("personal start choices", () => {
	const none = () => false;
	test("unset leaves the server's choice", () => {
		expect(personalStart({}, none, { helper: false })).toEqual({});
	});

	test("chosen on or off wins over the server's", () => {
		expect(personalStart({ startRadio: true, startLoop: false }, none, { helper: false })).toEqual({
			radio: true,
			loop: false,
		});
	});

	test("a server lock wins over theirs", () => {
		const locked = (key: string) => key === "loop";
		expect(personalStart({ startLoop: true, startAutoSkip: true }, locked, { helper: false })).toEqual({
			autoSkip: true,
		});
	});

	test("radio stays with the main bot", () => {
		expect(personalStart({ startRadio: true }, none, { helper: true })).toEqual({});
	});
});

describe("personal language", () => {
	test("their chosen language beats their Discord language", () => {
		setUserSetting("lang1", { language: Language.Korean });
		expect(memberLanguage(Locale.EnglishUS, "g7", "lang1")).toBe(Language.Korean);
	});

	test("unset: their Discord language", () => {
		expect(memberLanguage(Locale.Japanese, "g7", "lang2")).toBe(Language.Japanese);
	});

	test("a junk value is as if unset", () => {
		replaceUserSetting("lang3", { language: "xx" as Language });
		expect(memberLanguage(Locale.Japanese, "g7", "lang3")).toBe(Language.Japanese);
	});
});

describe("privacy defaults", () => {
	test("the report says which choices were made", () => {
		setPrivacy("p1", { chatContext: false });
		const report = privacyReport("p1");
		expect(report.chosen).toEqual(["chatContext"]);
		expect(report.defaults.listenHistory).toBe(true);
	});

	test("$unset goes back to the default and keeps other settings", () => {
		setUserSetting("p2", { showTranscript: true });
		setPrivacy("p2", { chatContext: false, usageHistory: false });
		setPrivacy("p2", {}, ["chatContext"]);
		expect(privacyReport("p2").chosen).toEqual(["usageHistory"]);
		expect(privacyReport("p2").choices.chatContext).toBe(true);
		expect(userSetting("p2").showTranscript).toBe(true);
		setPrivacy("p2", {}, ["usageHistory"]);
		expect(userSetting("p2").privacy).toBeUndefined();
	});
});

describe("typed follow-ups", () => {
	test("turning follow-ups off forgets what they typed, in every channel", () => {
		mentionMemory.remember("g8:c1:m1", [{ role: "user", content: "louder" }]);
		mentionMemory.remember("g8:c2:m1", [{ role: "user", content: "skip" }]);
		mentionMemory.remember("g8:c1:m2", [{ role: "user", content: "pause" }]);
		forgetMentionMemory("m1");
		expect(mentionMemory.recall("g8:c1:m1")).toEqual([]);
		expect(mentionMemory.recall("g8:c2:m1")).toEqual([]);
		expect(mentionMemory.recall("g8:c1:m2")).toHaveLength(1);
	});

	test("setPrivacy turning follow-ups off clears typed ones too", () => {
		mentionMemory.remember("g9:c1:m3", [{ role: "user", content: "louder" }]);
		setPrivacy("m3", { voiceMemory: false });
		expect(mentionMemory.recall("g9:c1:m3")).toEqual([]);
	});
});
