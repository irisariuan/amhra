import type { Command } from "../../lib/interaction";

import { ApplicationCommandType, ContextMenuCommandBuilder } from "discord.js";
import { joinCaller } from "../../lib/voice/joinCaller";

export default {
	data: new ContextMenuCommandBuilder()
		.setName("join")
		.setType(ApplicationCommandType.User),
	execute: joinCaller,
} as Command<ContextMenuCommandBuilder>;
