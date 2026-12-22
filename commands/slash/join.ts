import type { Command } from "../../lib/interaction";

import { SlashCommandBuilder } from "discord.js";
import { joinCaller } from "../../lib/voice/joinCaller";

export default {
	data: new SlashCommandBuilder()
		.setName("join")
		.setDescription("Join the voice channel"),
	execute: joinCaller,
} as Command<SlashCommandBuilder>;
