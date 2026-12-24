import { jsRuntimeArgs } from "./jsRuntime";
import { reachable, youtubeRoutes } from "./youtubeProxy";
import { runYtdlp } from "./ytdlpProcess";

/** What came of trying one proxy, for the dashboard. */
export interface ProxyTest {
	ok: boolean;
	/** `refused` is YouTube distrusting its address, as it may this machine's */
	problem?: "unreachable" | "refused" | "timeout" | "failed";
	/** yt-dlp's own words, without the proxy's login */
	detail?: string;
	elapsedMs: number;
}

/** The first video on YouTube: 19 seconds long, and not going anywhere */
const VIDEO = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
const TIMEOUT_MS = 45_000;

/**
 * Ask YouTube for a song's audio through one proxy, without downloading it:
 * a proxy that answers may still be one that YouTube refuses.
 */
export async function testProxy(address: string, timeoutMs = TIMEOUT_MS): Promise<ProxyTest> {
	const started = Date.now();
	const took = () => ({ elapsedMs: Date.now() - started });
	const route = { ...youtubeRoutes(address)[0], label: "" };
	if (!(await reachable(route))) return { ok: false, problem: "unreachable", ...took() };

	const run = runYtdlp(
		[VIDEO, "--simulate", "--format", "bestaudio", "-q", "--no-playlist", "--force-ipv4", ...jsRuntimeArgs()],
		() => [route],
	);
	run.stdout.on("error", () => {});
	run.stdout.resume();
	let late = false;
	const timer = setTimeout(() => {
		late = true;
		run.stop();
	}, timeoutMs);
	const code = await run.exitCode;
	clearTimeout(timer);
	if (code === 0) return { ok: true, ...took() };
	if (late) return { ok: false, problem: "timeout", ...took() };
	const detail = run.reason().slice(0, 500);
	const refused = /not a bot|LOGIN_REQUIRED|HTTP Error 429/i.test(detail);
	return { ok: false, problem: refused ? "refused" : "failed", detail, ...took() };
}
