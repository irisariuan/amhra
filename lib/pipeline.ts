import { readDeployState } from "./deploy";
import { readDeployHistory } from "./deployHistory";
import {
	type RepoPipeline,
	botDeploy,
	dashboardDeploy,
	latestBuild,
	toReleases,
	toRuns,
} from "./pipelineSummary";
import { deployBuilds, runningSha } from "./version";

/**
 * What the dashboard's CI/CD page shows: recent CI runs and releases of the
 * bot's and the dashboard's repositories, read from GitHub, and this host's
 * deploy state and history.
 *
 * GitHub allows 60 anonymous requests an hour per address, and the supervisor
 * on the same host spends some of them. So answers, and failures, are kept
 * for a while, and asked again with the ETag GitHub gave: a "not modified"
 * answer does not count against the limit, but only for requests with a
 * token. AMHRA_GITHUB_TOKEN, which the supervisor reads too, raises the limit
 * to 5000 an hour.
 */

/** The bot's repository; the supervisor reads the same variable (scripts/deploy/shell.ts). */
export function botRepo(): string {
	return process.env.AMHRA_REPO ?? "irisariuan/amhra";
}

export function dashboardRepo(): string {
	return process.env.AMHRA_DASHBOARD_REPO ?? "irisariuan/amhraDashboard";
}

const RUNS_PER_REPO = 10;
const RELEASES_PER_REPO = 10;

function token(): string | undefined {
	return process.env.AMHRA_GITHUB_TOKEN || undefined;
}

/** How long an answer is used before GitHub is asked again. */
function ttlMs(): number {
	return token() ? 30_000 : 600_000;
}

interface Cached {
	etag: string | null;
	body: unknown;
	at: number;
}
const cache = new Map<string, Cached>();
/** Failed asks, kept until `until` so a failing path is not asked every refresh. */
const failures = new Map<string, { error: Error; until: number }>();
/** Asks still waiting on GitHub, shared by callers that want the same path. */
const pending = new Map<string, Promise<unknown>>();

async function github(path: string, force: boolean): Promise<unknown> {
	const now = Date.now();
	const hit = cache.get(path);
	// A forced read still waits a few seconds between asks, so a button
	// pressed over and over cannot spend the hourly limit.
	if (hit && now - hit.at < (force ? (token() ? 15_000 : 120_000) : ttlMs())) return hit.body;
	const failed = failures.get(path);
	if (failed && now < failed.until) throw failed.error;
	const inFlight = pending.get(path);
	if (inFlight) return inFlight;
	const ask = askGitHub(path, hit, now).finally(() => pending.delete(path));
	pending.set(path, ask);
	return ask;
}

async function askGitHub(path: string, hit: Cached | undefined, now: number): Promise<unknown> {
	const headers: Record<string, string> = {
		Accept: "application/vnd.github+json",
		"User-Agent": "amhra-dashboard",
		"X-GitHub-Api-Version": "2022-11-28",
	};
	const t = token();
	if (t) headers.Authorization = `Bearer ${t}`;
	if (hit?.etag) headers["If-None-Match"] = hit.etag;
	const response = await fetch(`https://api.github.com${path}`, {
		headers,
		signal: AbortSignal.timeout(10_000),
	});
	if (response.status === 304 && hit) {
		hit.at = now;
		return hit.body;
	}
	if (!response.ok) {
		const limited =
			(response.status === 403 || response.status === 429) &&
			response.headers.get("x-ratelimit-remaining") === "0";
		const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
		const error = new Error(
			limited
				? "GitHub's rate limit is used up; set AMHRA_GITHUB_TOKEN to raise it"
				: response.status === 404
					? "GitHub cannot find the repository (private? set AMHRA_GITHUB_TOKEN)"
					: `GitHub answered ${response.status}`,
		);
		failures.set(path, {
			error,
			until: limited && reset > now ? reset : now + ttlMs(),
		});
		throw error;
	}
	const body: unknown = await response.json();
	failures.delete(path);
	cache.set(path, { etag: response.headers.get("etag"), body, at: now });
	return body;
}

async function repoPipeline(
	key: RepoPipeline["key"],
	repo: string,
	force: boolean,
): Promise<RepoPipeline> {
	const base: RepoPipeline = {
		key,
		repo,
		url: `https://github.com/${repo}`,
		runs: [],
		releases: [],
		latest: null,
		fetchedAt: null,
		error: null,
	};
	try {
		const [runs, releases] = await Promise.all([
			github(`/repos/${repo}/actions/runs?per_page=${RUNS_PER_REPO}`, force),
			github(`/repos/${repo}/releases?per_page=${RELEASES_PER_REPO}`, force),
		]);
		const list = toReleases(releases);
		const at = Math.min(
			cache.get(`/repos/${repo}/actions/runs?per_page=${RUNS_PER_REPO}`)?.at ?? Date.now(),
			cache.get(`/repos/${repo}/releases?per_page=${RELEASES_PER_REPO}`)?.at ?? Date.now(),
		);
		return {
			...base,
			runs: toRuns(runs),
			releases: list,
			latest: latestBuild(list),
			fetchedAt: new Date(at).toISOString(),
		};
	} catch (error) {
		return { ...base, error: (error as Error).message };
	}
}

/**
 * The whole CI/CD page, as GET /api/admin/pipeline serves it. The caller
 * passes the supervisor flags (lib/autoUpgrade.ts): importing that here would
 * load the whole bot, which tests of this module do not want.
 */
export async function collectPipeline(
	force = false,
	flags: { supervised: boolean; autoUpgrade: boolean } = {
		supervised: process.env.AMHRA_SUPERVISED === "1",
		autoUpgrade: false,
	},
) {
	const [bot, dashboard] = await Promise.all([
		repoPipeline("bot", botRepo(), force),
		repoPipeline("dashboard", dashboardRepo(), force),
	]);
	const state = readDeployState();
	const history = readDeployHistory(50);
	return {
		generatedAt: new Date().toISOString(),
		githubToken: token() !== undefined,
		repos: [bot, dashboard],
		/** The release (`build-N`) of each commit named here, also ones older than `releases` reaches. */
		builds: deployBuilds(state, history.flatMap((e) => [e.sha, e.from])),
		deploy: botDeploy({
			now: Date.now(),
			state,
			runningSha: runningSha(state),
			releases: bot.releases,
			history,
			supervised: flags.supervised,
			autoUpgrade: flags.autoUpgrade,
		}),
		dashboardDeploy: dashboardDeploy({
			state,
			managed: flags.supervised && Boolean(process.env.AMHRA_DASHBOARD_DIR),
			releases: dashboard.releases,
		}),
	};
}

export type Pipeline = Awaited<ReturnType<typeof collectPipeline>>;
