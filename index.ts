import { select } from "@inquirer/prompts";
import chalk from "chalk";
import { client, slashCommand } from "./lib/client";
import { calculateHash } from "./lib/core";
import { configureLog, loadLog, logger } from "./lib/log/logger";
import { startApi } from "./lib/server/host";
import { hasSecret, requireSecret } from "./lib/secrets";
import { readSetting } from "./lib/setting";
import { watch } from "node:fs";
import { updateYtdlpVersion } from "./lib/voice/ytdlp";
import { bindNativeVoice, missingVoicePrograms, voiceProblem } from "./lib/voice/native";
import { refreshHelpers } from "./lib/fleet/manager";
import { startLeaveSweeper } from "./lib/voice/leave";
import { bindQueueWaits } from "./lib/voice/core";
import { bindSchedules } from "./lib/voice/schedule";
import { bindAutoJoin } from "./lib/voice/autoJoin";
import { bindVoiceCommands } from "./lib/voice/voiceCommands";
import { startPrivacySweeps } from "./lib/privacy";
import { prisma } from "./lib/db/core";
import { type RecordDb, startRecords } from "./lib/records";
import { recordStores } from "./lib/recordStores";
import { moveBannedIds } from "./lib/bannedIds";
import { voiceCommandsAllowed } from "./lib/voice/voiceSetting";
import { bindMentionCommands } from "./lib/mention/mentionCommands";
import { enableContentIntent } from "./lib/mention/messageContent";
import { startAutoUpgrade, supervised } from "./lib/autoUpgrade";
import { startMaintenance } from "./lib/maintenance";
import { runningSha, versionLabel } from "./lib/version";

const log = logger("bot");

const setting = readSetting();

/** How often to look again for Rust programs that were not there at start. */
const VOICE_LOOK_MS = 10_000;

/**
 * Start the Rust voice. When it is not there, the bot runs without music or
 * voice commands, says so, and starts it as soon as it has been built.
 */
function startVoice(looking = false) {
	if (voiceProblem() === "missing") {
		if (!looking) {
			log.error(`The bot cannot play music or listen: its Rust voice programs are missing. Build them with: bun run build:native`, {
				detail: `Not found: ${missingVoicePrograms().join(", ")}`,
			});
		}
		setTimeout(() => startVoice(true), VOICE_LOOK_MS).unref();
		return;
	}
	bindNativeVoice(client);
	// Helper bots, for playing in more than one channel of a server.
	void refreshHelpers(client);
	if (voiceCommandsAllowed()) {
		log.info("Voice commands can be turned on per server");
		bindVoiceCommands(client, slashCommand);
	}
}

(async () => {
	const version = versionLabel(runningSha());
	configureLog({
		detail: () => readSetting().DETAIL_LOGGING === true,
		size: () => readSetting().QUEUE_SIZE ?? 0,
	});
	await loadLog();
	log.info(`Starting version ${version}`);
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
			log.error("Uncaught error", { error: e });
		});

		process.on("unhandledRejection", (error) => {
			log.error("Unhandled promise rejection", { error });
		});
		if (process.argv.includes("--version-warning")) {
			const hash = await calculateHash();
			const watchHandler = async () => {
				if ((await calculateHash()) !== hash) {
					log.warn(`Running version ${version}, but its files have changed since it started`);
				}
			};
			watch("index.ts", { recursive: true }, watchHandler);
			watch("lib", { recursive: true }, watchHandler);
			watch("commands", { recursive: true }, watchHandler);
		}
		if (!process.argv.includes("--no-ytdlp-update")) {
			await updateYtdlpVersion();
			setInterval(async () => {
				await updateYtdlpVersion()
			}, 1000 * 60 * 60 * 24 * 5); // every 5 days
		}
	}

	const token = requireSecret(result === "prod" ? "TOKEN" : "TESTING_TOKEN");
	// Before anything is recorded or looked up: the records may only be in the database.
	await startRecords(prisma as unknown as RecordDb, recordStores);
	moveBannedIds();
	// Bound before login so the very first track's `finished` report has a
	// handler; the sidecar starts here rather than on the first join, so a
	// failure to launch it is visible at boot instead of mid-song.
	startVoice();
	// "@Amhra play some lofi": on unless the owner turned it off.
	if (setting.MENTION_COMMANDS !== false) {
		// "Amhra, what is playing?" without a tag: read where the portal lets it.
		await enableContentIntent(client, token, (text) => log.warn(text));
		bindMentionCommands(client, slashCommand);
	}
	// Ends the gaps queues leave between songs.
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
	await startApi(client, setting.PORT);
	client.login(token);
	// Under the deploy supervisor, move to each new release CI published once
	// no server is listening. docs/DEPLOY.md.
	if (result === "prod" && supervised()) {
		log.info("Upgrades itself when every server is quiet");
		startAutoUpgrade(client);
		startMaintenance(client);
	}
})();
