import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";

/**
 * The JavaScript runtimes yt-dlp may use, best first.
 *
 * yt-dlp solves YouTube's player challenges in one of these. Without any, it
 * asks YouTube as a single client (visionos), the very one amhra-fetch has
 * just been refused as, so the fallback fails the same way. By itself yt-dlp
 * looks only for deno, and only on `PATH`, which for a bot started by launchd
 * or systemd is not the shell's.
 */
const RUNTIMES = ["deno", "node", "bun"] as const;

/** Where package managers and the runtimes' own installers put them */
function commonDirs(): string[] {
	return [
		"/opt/homebrew/bin",
		"/usr/local/bin",
		"/usr/bin",
		"/snap/bin",
		join(homedir(), ".deno/bin"),
		join(homedir(), ".bun/bin"),
	];
}

function isExecutable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * Every runtime found on this machine, as yt-dlp's `RUNTIME:PATH`.
 *
 * All of them are named rather than only the best, because yt-dlp skips one
 * that is too old and takes the next.
 */
export function jsRuntimes(
	dirs: string[] = [
		...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
		...commonDirs(),
	],
	running: string = process.execPath,
): string[] {
	return RUNTIMES.flatMap((name) => {
		// The one running the bot is known to work, wherever it is installed.
		const candidates = [
			...(basename(running) === name ? [running] : []),
			...dirs.map((dir) => join(dir, name)),
		];
		const path = candidates.find(isExecutable);
		return path ? [`${name}:${path}`] : [];
	});
}

/** The same, as arguments for a yt-dlp command line */
export function jsRuntimeArgs(runtimes: string[] = jsRuntimes()): string[] {
	return runtimes.flatMap((runtime) => ["--js-runtimes", runtime]);
}
