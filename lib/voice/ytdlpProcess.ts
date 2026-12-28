import { type ChildProcess, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { borrowGuest, refusedAsBot } from "./guestCookies";
import { type Route, explainRoute, reachable, routeEnv, youtubeRoutes } from "./youtubeProxy";

export interface YtdlpRun {
	/**
	 * What yt-dlp writes. Ends when it exits, whatever its exit code, and
	 * breaks off with an error when it could not be run at all. Destroying it
	 * stops yt-dlp.
	 */
	stdout: PassThrough;
	/** Settles before `stdout` ends; null when it was stopped or never ran */
	exitCode: Promise<number | null>;
	/** Why it failed, one part for each route tried */
	reason(): string;
	/** Stop it, ending `stdout` where it is */
	stop(): void;
}

/**
 * Run yt-dlp, over each way out to YouTube in turn until one works.
 *
 * Only a run that failed before writing anything is tried again over the next
 * route: once audio has been handed on, starting over would play it twice.
 */
export function runYtdlp(args: string[], routes = youtubeRoutes): YtdlpRun {
	const stdout = new PassThrough();
	const reasons: string[] = [];
	let child: ChildProcess | undefined;
	let stopped = false;
	let written = false;
	let settle: (code: number | null) => void = () => {};
	const exitCode = new Promise<number | null>((resolve) => {
		settle = resolve;
	});

	const stop = () => {
		stopped = true;
		if (child && child.exitCode === null) child.kill("SIGTERM");
	};
	stdout.once("close", stop);

	const attempt = (route: Route) =>
		new Promise<{ code: number | null; guestRefused: boolean }>((resolve, reject) => {
			const guest = borrowGuest(route);
			// A listed format can still return 403. Probe it before committing stdout.
			const running = spawn(process.env.YTDLP_PATH || "yt-dlp", [...args, "--check-formats", ...guest.args], {
				stdio: ["ignore", "pipe", "pipe"],
				env: routeEnv(route),
			});
			child = running;
			// yt-dlp runs with -q, so this is quiet unless something went wrong.
			let stderr = "";
			running.stderr.on("data", (chunk: Buffer) => {
				stderr += chunk.toString();
			});
			running.stdout.once("data", () => {
				written = true;
			});
			running.stdout.pipe(stdout, { end: false });
			running.once("error", (error) => {
				guest.settle("failed");
				reject(error);
			});
			running.once("close", (code) => {
				if (code !== 0) {
					const last = refusedAsBot(stderr) && !route.proxy
						? "YouTube requires sign-in to confirm you’re not a bot. Set or refresh YOUTUBE_COOKIES_FILE."
						: stderr.trim().split("\n").at(-1);
					reasons.push(explainRoute(route, last || `exit ${code}`));
				}
				const refused = code !== 0 && refusedAsBot(stderr);
				guest.settle(code === 0 ? "answered" : refused ? "refused" : "failed");
				resolve({ code, guestRefused: refused && guest.known });
			});
		});

	const run = async () => {
		let code: number | null = null;
		for (const route of routes()) {
			if (!(await reachable(route))) {
				reasons.push(explainRoute(route, "cannot be reached"));
				continue;
			}
			if (stopped) return null;
			let tried = await attempt(route);
			// Kept cookies must never be worse than none: once more as a new guest.
			if (tried.guestRefused && !written && !stopped) tried = await attempt(route);
			code = tried.code;
			if (code === 0 || written || stopped) break;
		}
		return code;
	};
	run().then(
		(code) => {
			settle(code);
			stdout.end();
		},
		(error: Error) => {
			reasons.push(error.message);
			settle(null);
			stdout.destroy(error);
		},
	);

	return { stdout, exitCode, reason: () => reasons.join("; "), stop };
}
