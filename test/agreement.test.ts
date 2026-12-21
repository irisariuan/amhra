import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agree, hearsVoice, hearsVoiceIn, isAmhraUser, onVoiceUsersChange, voiceUsers } from "../lib/agreement";
import { needsAgreement } from "../lib/agreementNotice";
import { setPrivacy } from "../lib/privacy";
import { useUserSettingFile } from "../lib/userSetting";

const dir = mkdtempSync(join(tmpdir(), "agreement-"));
useUserSettingFile(join(dir, "users.json"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("Amhra users", () => {
	test("nobody is an Amhra user, or heard, until they agree", () => {
		expect(isAmhraUser("1")).toBe(false);
		expect(hearsVoice("1")).toBe(false);
		expect(hearsVoiceIn(undefined)).toBe(false);
		// Voice commands are on by default, but only for those who agreed.
		expect(hearsVoiceIn({ privacy: { voiceCommands: true } })).toBe(false);
	});

	test("agreeing is reported once, and makes them heard", () => {
		let changes = 0;
		onVoiceUsersChange(() => changes++);
		expect(agree("2", 1000)).toBe(true);
		expect(agree("2", 2000)).toBe(false);
		expect(changes).toBe(1);
		expect(isAmhraUser("2")).toBe(true);
		expect(hearsVoice("2")).toBe(true);
		expect(voiceUsers()).toContain("2");
	});

	test("an Amhra user who turns voice commands off is not heard", () => {
		agree("3");
		setPrivacy("3", { voiceCommands: false });
		expect(isAmhraUser("3")).toBe(true);
		expect(hearsVoice("3")).toBe(false);
		expect(voiceUsers()).not.toContain("3");
		setPrivacy("3", { voiceCommands: true });
		expect(hearsVoice("3")).toBe(true);
	});

	test("turning voice commands on without agreeing does not make them heard", () => {
		setPrivacy("4", { voiceCommands: true });
		expect(hearsVoice("4")).toBe(false);
		expect(voiceUsers()).not.toContain("4");
	});

	test("commands wait for agreement, but /privacy never does", () => {
		expect(needsAgreement("5", "play")).toBe(true);
		expect(needsAgreement("5", "privacy")).toBe(false);
		agree("5");
		expect(needsAgreement("5", "play")).toBe(false);
	});
});
