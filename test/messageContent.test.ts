import { describe, expect, test } from "bun:test";
import { ApplicationFlags } from "discord.js";
import { contentIntentAllowed } from "../lib/mention/messageContent";

describe("Message Content Intent in the developer portal", () => {
	test("either portal flag allows it", () => {
		expect(contentIntentAllowed(ApplicationFlags.GatewayMessageContent)).toBe(true);
		expect(contentIntentAllowed(ApplicationFlags.GatewayMessageContentLimited)).toBe(true);
		expect(contentIntentAllowed(ApplicationFlags.GatewayMessageContentLimited | ApplicationFlags.GatewayGuildMembersLimited)).toBe(true);
	});

	test("anything else does not", () => {
		expect(contentIntentAllowed(0)).toBe(false);
		expect(contentIntentAllowed(ApplicationFlags.GatewayGuildMembersLimited)).toBe(false);
		expect(contentIntentAllowed(undefined)).toBe(false);
		expect(contentIntentAllowed(null)).toBe(false);
	});
});
