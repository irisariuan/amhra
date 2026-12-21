import { select } from "@inquirer/prompts";
import chalk from "chalk";
import { client, slashCommand } from "./lib/client";
import { calculateHash } from "./lib/core";
import { exp, globalApp } from "./lib/misc";
import { initServer } from "./lib/server/core";
import { hasSecret, requireSecret } from "./lib/secrets";
import { readSetting } from "./lib/setting";
import { watch } from "node:fs";
import { updateYtdlpVersion } from "./lib/voice/ytdlp";
import { bindNativeVoice, nativeVoiceActive } from "./lib/voice/native";
import { refreshHelpers } from "./lib/fleet/manager";
import { startLeaveSweeper } from "./lib/voice/leave";
import { bindQueueWaits } from "./lib/voice/core";
import { bindSchedules } from "./lib/voice/schedule";
import { bindAutoJoin } from "./lib/voice/autoJoin";
import { bindVoiceCommands } from "./lib/voice/voiceCommands";
import { startPrivacySweeps } from "./lib/privacy";
import { voiceCommandsAllowed } from "./lib/voice/voiceSetting";
import { bindMentionCommands } from "./lib/mention/mentionCommands";
import { enableContentIntent } from "./lib/mention/messageContent";
import { startAutoUpgrade, supervised } from "./lib/autoUpgrade";
import { startMaintenance } from "./lib/maintenance";

const setting = readSetting();

(async () => {
	const hash = await calculateHash();
	console.log(`Running on version ${chalk.bold(hash)}`);
	let result: "prod" | "dev";
	if (process.argv.includes("--prod") && hasSecret("TOKEN")) {
		console.log(chalk.bgGreen.whiteBright("Flagged Production Mode"));
		result = "prod";
	} else {
		const choices: { name: string; value: "prod" | "dev" }[] = [];
		if (hasSecret("TOKEN")) {
			choices.push({ name: "Production", value: "prod" });
		}
		if (hasSecret("TESTING_TOKEN")) {
			choices.push({ name: "Development", value: "dev" });
		}
		if (choices.length === 0) {
			return console.log(
				chalk.bgRed.whiteBright(
					"No token is provided: set TOKEN or TESTING_TOKEN in .env",
				),
			);
		}
		result = await select({ choices: choices, message: "Mode" });
	}
	if (result === "prod") {
		process.on("uncaughtException", (e) => {
			globalApp.err(`Uncaught Error: ${e}`);
		});

		process.on("unhandledRejection", (error) => {
			globalApp.err("Unhandled promise rejection:", error);
		});
		const watchHandler = async () => {
			const newHash = await calculateHash();
			if (newHash !== hash) {
				console.log(
					chalk.yellow(
						`You are on version ${chalk.bold(hash)}, while the newest version is ${chalk.bold(newHash)}`,
					),
				);
			}
		};
		if (process.argv.includes("--version-warning")) {
			watch("index.ts", { recursive: true }, watchHandler);
			watch("lib", { recursive: true }, watchHandler);
			watch("commands", { recursive: true }, watchHandler);
		}
		if (setting.USE_YOUTUBE_DL && !process.argv.includes("--no-ytdlp-update")) {
			await updateYtdlpVersion();
			setInterval(async () => {
				await updateYtdlpVersion()
			}, 1000 * 60 * 60 * 24 * 5); // every 5 days
		}
	}

	const token = requireSecret(result === "prod" ? "TOKEN" : "TESTING_TOKEN");
	// Bound before login so the very first track's `finished` report has a
	// handler; the sidecar starts here rather than on the first join, so a
	// failure to launch it is visible at boot instead of mid-song.
	if (nativeVoiceActive()) {
		console.log(chalk.bgBlue.whiteBright("Voice runs through the Rust sidecar"));
		bindNativeVoice(client);
		// Helper bots, for playing in more than one channel of a server.
		void refreshHelpers(client);
		if (voiceCommandsAllowed()) {
			console.log(chalk.bgBlue.whiteBright("Voice commands can be turned on per server"));
			bindVoiceCommands(client, slashCommand);
		}
	}
	// "@Amhra play some lofi": on unless the owner turned it off.
	if (setting.MENTION_COMMANDS !== false) {
		// "Amhra, what is playing?" without a tag: read where the portal lets it.
		await enableContentIntent(client, token, (text) => globalApp.warn(text));
		bindMentionCommands(client, slashCommand);
	}
	// Ends the gaps queues leave between songs, on either backend.
	bindQueueWaits(client);
	// Watches for players to go idle and for channels to empty out. Started
	// before login so a guild the bot is already in when it reconnects is swept
	// like any other.
	startLeaveSweeper(client);
	// Before login too: the voice state that clears a guild's schedules can
	// arrive as soon as the gateway is up.
	bindSchedules(client);
	// Likewise: a member joining voice can be the first event after login.
	bindAutoJoin(client);
	// Wake clips and command use past their keep are deleted, voice or not.
	startPrivacySweeps();
	const app = await initServer(client);
	app.listen(setting.PORT, () =>
		exp.log(
			chalk.blue.bold("Listening on port ") +
				chalk.greenBright.italic(setting.PORT),
		),
	);
	client.login(token);
	// Under the deploy supervisor, move to each new release CI published once
	// no server is listening. docs/DEPLOY.md.
	if (result === "prod" && supervised()) {
		console.log(chalk.bgBlue.whiteBright("Upgrades itself when every server is quiet"));
		startAutoUpgrade(client);
		startMaintenance(client);
	}
})();
