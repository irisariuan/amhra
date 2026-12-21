import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { LogFile } from "../lib/setting";

/**
 * Pieces the command-line tools share: input checks, the `.env` writer and a
 * wrapper that gives every tool the same exit codes. Kept free of prompts and
 * of the bot's own startup, so tests can import it.
 */

/** Log files the server can preload, as `GlobalSettingSchema` allows them. */
export const LOG_FILES: readonly LogFile[] = [
	"errim",
	"error",
	"errwn",
	"express",
	"main",
];

/** A Discord id: 17 to 20 digits, nothing else. */
export function isSnowflake(value: string): boolean {
	return /^\d{17,20}$/.test(value.trim());
}

/** A whole number from `min` to `max`, or `undefined`. */
export function parseWholeNumber(
	value: string,
	min: number,
	max = Number.MAX_SAFE_INTEGER,
): number | undefined {
	const text = value.trim();
	if (!/^\d+$/.test(text)) return undefined;
	const n = Number(text);
	return n >= min && n <= max ? n : undefined;
}

/** A finite number above zero (decimals allowed), or `undefined`. */
export function parsePositive(value: string): number | undefined {
	const text = value.trim();
	if (text === "") return undefined;
	const n = Number(text);
	return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** An absolute http(s) URL with a host. */
export function isHttpUrl(value: string): boolean {
	try {
		const url = new URL(value.trim());
		return (
			(url.protocol === "http:" || url.protocol === "https:") &&
			url.hostname.length > 0
		);
	} catch {
		return false;
	}
}

/**
 * A bare host, such as `amhra.example.com` or `localhost:3000`: what the bot
 * puts between `https://` and `/dashboard`, so no scheme, path or login.
 */
export function isHost(value: string): boolean {
	const text = value.trim();
	if (text === "" || /[/?#@\s]/.test(text)) return false;
	try {
		return new URL(`http://${text}`).host === text.toLowerCase();
	} catch {
		return false;
	}
}

/**
 * Comma-separated log file names. Returns the list, or a message naming the
 * first unknown one.
 */
export function parseLogFiles(value: string): LogFile[] | string {
	const names = value
		.split(",")
		.map((name) => name.trim())
		.filter((name) => name.length > 0);
	for (const name of names) {
		if (!LOG_FILES.includes(name as LogFile)) {
			return `Unknown log file "${name}". Use any of: ${LOG_FILES.join(", ")}`;
		}
	}
	return [...new Set(names)] as LogFile[];
}

/**
 * Why `value` cannot go into `.env` so that it reads back the same, or
 * `undefined` when it can. Bun loads `.env` itself (its values win over
 * dotenv's) and expands `$NAME` even inside single quotes; the only escape it
 * knows, `\$`, dotenv keeps as written. And a value holding all three quote
 * characters has no quote left to wrap it in.
 */
export function envValueProblem(value: string): string | undefined {
	if (value.includes("$")) {
		return "This value contains `$`, which cannot be written to .env so that it reads back the same; change it to one without `$`.";
	}
	if (/'/.test(value) && /"/.test(value) && /`/.test(value)) {
		return "This value contains all three quote characters (' \" `), which cannot be written to .env so that it reads back the same.";
	}
	return undefined;
}

/**
 * Quote a value for `.env` only when dotenv would otherwise misread it:
 * spaces, `#` (a comment), quotes or a backslash. Throws for a value
 * `envValueProblem` turns away, rather than write one that reads back wrong.
 */
export function envValue(value: string): string {
	const problem = envValueProblem(value);
	if (problem) throw new Error(problem);
	if (!/[\s#"'`\\]/.test(value)) return value;
	if (!value.includes("'")) return `'${value}'`;
	if (!value.includes('"')) return `"${value}"`;
	return `\`${value}\``;
}

/**
 * `existing` with every non-empty value set, replacing an earlier definition
 * of the same name (also one written as `export NAME=`) rather than adding a
 * second, whose winner would depend on the loader.
 */
export function mergeEnv(existing: string, values: Record<string, string>) {
	const trimmed = existing.replace(/(\r?\n)+$/, "");
	const lines = trimmed.length > 0 ? trimmed.split(/\r?\n/) : [];
	for (const [key, value] of Object.entries(values)) {
		if (!value) continue;
		const line = `${key}=${envValue(value)}`;
		const pattern = new RegExp(`^\\s*(export\\s+)?${key}\\s*=`);
		const at = lines.findIndex((existingLine) => pattern.test(existingLine));
		if (at === -1) lines.push(line);
		else lines[at] = line;
	}
	return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

/**
 * Merge credentials into the `.env` at `path`. The file holds bot tokens, so
 * it is left readable by its owner only (0600), also when it already existed.
 */
export function writeEnv(path: string, values: Record<string, string>) {
	const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
	writeFileSync(path, mergeEnv(existing, values), { mode: 0o600 });
	if (process.platform !== "win32") chmodSync(path, 0o600);
	return path;
}

/**
 * Run a tool's `main`, so every tool ends the same way: exit code 0 when it
 * finished, 130 when the person pressed Ctrl+C at a prompt, 1 on an error,
 * with the message rather than a stack trace from the prompt library.
 */
export function runTool(main: () => Promise<void>) {
	// Exit explicitly: a module the tool loads (lib/voice/stream.ts) has a
	// `beforeExit` handler that would otherwise end the process with its own
	// code. `process.exit` skips `beforeExit`.
	main().then(
		() => process.exit(0),
		(error: unknown) => {
			if (error instanceof Error && error.name === "ExitPromptError") {
				console.error("\nCancelled.");
				process.exit(130);
			}
			console.error(error instanceof Error ? error.message : error);
			process.exit(1);
		},
	);
}
