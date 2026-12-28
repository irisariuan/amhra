import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cacheDir } from "./cache";
import { type Route, routeIdentity } from "./youtubeProxy";

/**
 * Guest cookies: what YouTube gives a browser nobody has signed in to, kept so
 * that it sees one returning visitor rather than a new one for every song.
 *
 * There is a file for each way out to YouTube, in the format yt-dlp reads and
 * writes. amhra-fetch keeps the same files (`rust/amhra-fetch/src/guest.rs`),
 * so the names have to stay in step with it.
 */

function fnv1a(text: string): string {
	let hash = 0xcbf29ce484222325n;
	for (const byte of Buffer.from(text, "utf8")) {
		hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
	}
	return hash.toString(16).padStart(16, "0");
}

export const guestFile = (route: Route, dir = cacheDir()) =>
	join(dir, "guests", `${fnv1a(routeIdentity(route))}.txt`);

/** Whether a refusal is about who is asking, not about the video. */
export const refusedAsBot = (reason: string) => reason.includes("not a bot");

const hasGuest = (file: string) => existsSync(file) && readFileSync(file, "utf8").includes("\tVISITOR_INFO1_LIVE\t");

export interface Guest {
	/** There was one kept; otherwise yt-dlp starts as a new visitor */
	known: boolean;
	args: string[];
	/** yt-dlp has exited. Keeps the guest it answered to, and drops one refused. */
	settle(outcome: "answered" | "refused" | "failed"): void;
}

/**
 * The guest for one run of yt-dlp: a copy, because yt-dlp writes to the file it
 * is given as it exits, and several run at once. A configured account
 * must be readable, while a missing guest just starts a new visitor.
 */
export function borrowGuest(route: Route, dir = cacheDir()): Guest {
	const account = !route.proxy && process.env.YOUTUBE_COOKIES_FILE;
	if (account) {
		// yt-dlp rewrites its jar. Never write back to the account or guest cache.
		const copy = join(tmpdir(), `amhra-session-${randomUUID()}.txt`);
		try {
			const contents = readFileSync(account);
			writeFileSync(copy, contents, { mode: 0o600, flag: "wx" });
		} catch {
			throw new Error("Cannot copy YOUTUBE_COOKIES_FILE for yt-dlp");
		}
		return {
			known: false,
			args: ["--ignore-config", "--proxy", "", "--cookies", copy],
			settle() {
				rmSync(copy, { force: true });
			},
		};
	}
	const file = guestFile(route, dir);
	const copy = join(tmpdir(), `amhra-guest-${randomUUID()}.txt`);
	let known = false;
	try {
		if (hasGuest(file)) {
			copyFileSync(file, copy);
			known = true;
		}
	} catch {}
	return {
		known,
		args: ["--cookies", copy],
		settle(outcome) {
			try {
				if (outcome === "refused") rmSync(file, { force: true });
				if (outcome === "answered" && hasGuest(copy)) {
					// Put aside and renamed, as another download may be reading it.
					const aside = `${file}.${randomUUID()}.tmp`;
					mkdirSync(dirname(file), { recursive: true });
					copyFileSync(copy, aside);
					renameSync(aside, file);
				}
				rmSync(copy, { force: true });
			} catch {}
		},
	};
}
