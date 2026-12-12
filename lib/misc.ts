import type { GuildMember } from "discord.js";
import chalk from "chalk";
import { event } from "./server/event";
import { appendFile, writeFile } from "node:fs/promises";
import removeAnsi from "strip-ansi";
import { existsSync } from "node:fs";
import { Language } from "./interaction";
import { languageText } from "./language";

export async function addLogLine(data: string, logCategory: string) {
	if (!existsSync(`${process.cwd()}/data/log/${logCategory}.log`)) {
		await writeFile(`${process.cwd()}/data/log/${logCategory}.log`, "");
	}
	await appendFile(
		`${process.cwd()}/data/log/${logCategory}.log`,
		`T${Date.now()}: ${data}\n`,
		{
			encoding: "utf8",
		},
	);
}
export function baseLog(...data: unknown[]) {
	console.log(chalk.gray.italic(`T${Date.now()}`), ...data);
}

export function baseError(...data: unknown[]) {
	console.error(chalk.gray.italic(`T${Date.now()}`), ...data);
}

export const exp = {
	log(...args: unknown[]) {
		baseLog(chalk.magenta("[EXPRESS] ") + args.join());
		event.emit("log", removeAnsi(args.join()), "explog");
		addLogLine(removeAnsi(args.join()), "express");
	},
	error(...args: unknown[]) {
		baseLog(chalk.redBright("[EXPRESS_ERROR] ") + args.join());
		event.emit("log", removeAnsi(args.join()), "experr");
		addLogLine(`Express: ${removeAnsi(args.join())}`, "error");
	},
};

export const dcb = {
	log(...args: unknown[]) {
		baseLog(chalk.blue("[DISCORD] ") + args.join());
		event.emit("log", removeAnsi(args.join()), "dcblog");
		addLogLine(removeAnsi(args.join()), "main");
	},
};

export const globalApp = {
	err(...args: unknown[]) {
		baseError(chalk.red("[ERROR]"), ...args);
		event.emit("log", removeAnsi(args.join()), "error");
		addLogLine(removeAnsi(args.join()), "error");
	},
	warn(...args: unknown[]) {
		baseLog(chalk.yellow("[WARN] ") + args.join());
		event.emit("log", removeAnsi(args.join()), "warn");
		addLogLine(`Warn: ${removeAnsi(args.join())}`, "errwn");
	},
	important(...args: unknown[]) {
		baseLog(
			`${chalk.bgYellowBright.whiteBright.bold("[IMPORTANT]")} ${args.join()}`,
		);
		event.emit("log", removeAnsi(args.join()), "important");
		addLogLine(`Important: ${removeAnsi(args.join())}`, "errim");
	},
};

export const misc = {
	errorMessageObj(language: Language) {
		return {
			content: languageText("error", language),
			ephemeral: true,
		};
	},
	prefixFormatter(format: string): (input: string) => string {
		return (input) => {
			return `${format} ${input}`;
		};
	},
	addLogLine,
	createFormattedName(member: GuildMember) {
		return `${member?.nickname ?? member?.user?.displayName} (${member?.user?.tag}, ID: ${member?.user?.id})`;
	},
	/**
	 * A random token of n letters and digits, for session and visitor logins.
	 * Uses the system's secure random source: Math.random is predictable, so
	 * tokens made with it could be guessed. Bytes of 248 and above are thrown
	 * away so that every letter is equally likely (248 = 4 x 62).
	 */
	generateToken(n: number) {
		const chars =
			"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
		const limit = 256 - (256 % chars.length);
		let token = "";
		while (token.length < n) {
			for (const byte of crypto.getRandomValues(new Uint8Array(n))) {
				if (byte < limit) token += chars[byte % chars.length];
				if (token.length === n) break;
			}
		}
		return token;
	},
	removeBearer(input: string) {
		if (input.startsWith("Bearer ")) {
			return input.slice(7);
		}
		return input;
	},
};
