import { confirm, input, password } from "@inquirer/prompts";
import chalk from "chalk";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LogFile, Setting } from "../lib/setting";
import { writeJsonSync } from "../lib/setting";
import {
	isHost,
	isHttpUrl,
	isSnowflake,
	envValueProblem,
	parseLogFiles,
	parsePositive,
	parseWholeNumber,
	runTool,
	writeEnv,
} from "./shared";

/**
 * First-time setup: asks for the bot's credentials and basic settings.
 *
 *   bun tools/setting.ts
 *
 * Credentials go to `.env` (owner-only), everything else to data/setting.json.
 * Run again on a configured bot, it keeps every setting it does not ask about,
 * such as the ones changed from the dashboard since.
 */

const SNOWFLAKE_HINT = "A Discord id is 17 to 20 digits";

runTool(async () => {
	const dataDir = join(process.cwd(), "data");
	const settingPath = join(dataDir, "setting.json");
	const envPath = join(process.cwd(), ".env");

	// Credentials are collected here but written to .env, never to
	// data/setting.json, which the dashboard can read and edit.
	const secrets: Record<string, string> = {};

	const setting: Setting = {
		CLIENT_ID: "",
		TEST_CLIENT_ID: "",
		PORT: 3000,
		RATE_LIMIT: 0,
		DETAIL_LOGGING: false,
		QUEUE_SIZE: 0,
		WEBSITE: null,
		HTTPS: false,
		PREFIX: "!",
		PRELOAD: [],
		REDIRECT_URI: "",
		SEEK: true,
		USE_YOUTUBE_DL: false,
		VOLUME_MODIFIER: 1,
		AUTO_LEAVE: 15 * 60 * 1000,
		AUTO_LEAVE_ALONE: 60 * 1000,
		USE_COOKIES: false,
		BANNED_IDS: [],
		MAX_CACHE_IN_GB: 1,
		MAX_REPLAY_BUFFER_IN_SEC: 30,
		MAX_STREAM_BUFFER_IN_MB: 34,
	};

	// Tokens are typed into a masked prompt so they do not stay on screen or
	// in a terminal recording.
	secrets.TOKEN = (
		await password({
			message: "Bot token",
			mask: "*",
			validate: (v) =>
				v.trim().length > 0
					? (envValueProblem(v.trim()) ?? true)
					: "The bot token is required",
		})
	).trim();
	setting.CLIENT_ID = (
		await input({
			message: "Bot application id",
			validate: (v) => isSnowflake(v) || SNOWFLAKE_HINT,
		})
	).trim();

	if (await confirm({ message: "Set up a development bot?", default: false })) {
		secrets.TESTING_TOKEN = (
			await password({
				message: "Development bot token",
				mask: "*",
				validate: (v) =>
					v.trim().length > 0
						? (envValueProblem(v.trim()) ?? true)
						: "The token is required",
			})
		).trim();
		setting.TEST_CLIENT_ID = (
			await input({
				message: "Development bot application id",
				validate: (v) => isSnowflake(v) || SNOWFLAKE_HINT,
			})
		).trim();
	}

	if (await confirm({ message: "Use a port other than 3000?", default: false })) {
		setting.PORT = parseWholeNumber(
			await input({
				message: "Port",
				validate: (v) =>
					parseWholeNumber(v, 1, 65535) !== undefined ||
					"A whole number from 1 to 65535",
			}),
			1,
			65535,
		) as number;
	}
	if (await confirm({ message: "Enable rate limit?", default: true })) {
		setting.RATE_LIMIT = parseWholeNumber(
			await input({
				message: "Requests allowed per 15 minutes",
				default: "100",
				validate: (v) =>
					parseWholeNumber(v, 1) !== undefined || "A whole number above 0",
			}),
			1,
		) as number;
	}
	setting.DETAIL_LOGGING = await confirm({
		message: "Use detailed logging?",
		default: false,
	});
	if (
		await confirm({
			message: "Is the dashboard on its own website?",
			default: false,
		})
	) {
		setting.WEBSITE = (
			await input({
				message: "Website host, without https:// (e.g. amhra.example.com)",
				validate: (v) =>
					isHost(v) || "Just the host, such as amhra.example.com",
			})
		).trim();
		setting.HTTPS = await confirm({
			message: "Is it served over HTTPS?",
			default: true,
		});
	}
	setting.MAX_CACHE_IN_GB = parsePositive(
		await input({
			message: "Maximum audio cache size, in GB",
			default: "1",
			validate: (v) => parsePositive(v) !== undefined || "A number above 0",
		}),
	) as number;
	if (
		await confirm({
			message: "Limit how many log lines are kept in memory?",
			default: false,
		})
	) {
		setting.QUEUE_SIZE = parseWholeNumber(
			await input({
				message: "Log lines to keep",
				default: "4000",
				validate: (v) =>
					parseWholeNumber(v, 1) !== undefined || "A whole number above 0",
			}),
			1,
		) as number;
	}
	setting.USE_YOUTUBE_DL = await confirm({
		message: "Download with yt-dlp?",
		default: true,
	});
	setting.SEEK = await confirm({
		message: "Allow seeking within a song?",
		default: true,
	});
	setting.VOLUME_MODIFIER = parsePositive(
		await input({
			message: "Volume multiplier",
			default: "1",
			validate: (v) => parsePositive(v) !== undefined || "A number above 0",
		}),
	) as number;
	setting.AUTO_LEAVE =
		(parsePositive(
			await input({
				message: "Leave after this many minutes without playing",
				default: "15",
				validate: (v) => parsePositive(v) !== undefined || "A number above 0",
			}),
		) as number) *
		60 *
		1000;
	setting.AUTO_LEAVE_ALONE =
		(parseWholeNumber(
			await input({
				message: "Seconds to stay in an empty voice channel",
				default: "60",
				validate: (v) =>
					parseWholeNumber(v, 0) !== undefined || "A whole number, 0 or more",
			}),
			0,
		) as number) * 1000;
	setting.PREFIX = await input({
		message: "Command prefix",
		default: "!",
		validate: (v) => v.trim().length > 0 || "The prefix cannot be empty",
	});
	setting.REDIRECT_URI = (
		await input({
			message: "OAuth2 redirect URI",
			default: `http://localhost:${setting.PORT}/callback`,
			validate: (v) => isHttpUrl(v) || "A full http:// or https:// address",
		})
	).trim();
	setting.PRELOAD = parseLogFiles(
		await input({
			message: "Log files to load at start (comma separated)",
			default: "errim,error,errwn,express,main",
			validate: (v) => {
				const parsed = parseLogFiles(v);
				return typeof parsed === "string" ? parsed : true;
			},
		}),
	) as LogFile[];

	secrets.OAUTH_TOKEN = (
		await password({
			message: "OAuth2 client secret (leave blank to skip the dashboard login)",
			mask: "*",
			validate: (v) => envValueProblem(v.trim()) ?? true,
		})
	).trim();

	const cookiesPath = join(dataDir, "cookies.json");
	const newCookies = !existsSync(cookiesPath);
	setting.USE_COOKIES = await confirm({
		message: "Use YouTube cookies (from data/cookies.json)?",
		default: false,
	});

	// A bot set up before keeps what this setup does not ask about, such as
	// voice and crossfade settings changed from the dashboard since.
	const existing: Partial<Setting> = existsSync(settingPath)
		? JSON.parse(readFileSync(settingPath, "utf8"))
		: {};
	// Defaults for what was not asked go in only where nothing is saved yet:
	// a rerun must not empty the ban list or forget the development bot.
	const unasked: (keyof Setting)[] = [
		"BANNED_IDS",
		"MAX_REPLAY_BUFFER_IN_SEC",
		"MAX_STREAM_BUFFER_IN_MB",
	];
	if (!secrets.TESTING_TOKEN) unasked.push("TEST_CLIENT_ID");
	const merged: Setting = { ...existing, ...setting };
	for (const key of unasked) {
		if (existing[key] !== undefined) {
			(merged as unknown as Record<string, unknown>)[key] = existing[key];
		}
	}

	const write = await confirm({
		message: existsSync(settingPath)
			? "Update data/setting.json and .env? (settings not asked here are kept)"
			: "Write data/setting.json and .env?",
		default: true,
	});
	if (!write) {
		console.log(JSON.stringify(merged, null, 4));
		console.log(
			`Credentials for .env:\n${Object.entries(secrets)
				.filter(([, value]) => value)
				.map(([key]) => `${key}=<set>`)
				.join("\n")}`,
		);
		return;
	}

	mkdirSync(dataDir, { recursive: true });
	writeJsonSync(settingPath, merged);
	writeEnv(envPath, secrets);
	if (newCookies) {
		writeFileSync(cookiesPath, '{"cookies": []}\n');
		console.log("Created data/cookies.json; fill it in to use cookies.");
	}
	console.log(
		`Done! Credentials went to ${envPath} (owner-only), everything else to ${settingPath}.`,
	);
	console.log(
		chalk.bold(
			`Run ${chalk.bgGrey.whiteBright("bun tools/register.ts")} to register the slash commands.`,
		),
	);
});
