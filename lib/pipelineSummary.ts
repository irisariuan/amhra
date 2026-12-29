import { type DeployState, handPulled, standingFailure } from "./deploy";
import type { DeployEvent } from "./deployHistory";

/**
 * The pure half of the dashboard's CI/CD page: turning what GitHub answers
 * and the deploy state file into plain rows. lib/pipeline.ts does the
 * fetching. Kept apart so it can be tested without the network.
 */

/** One GitHub Actions run, trimmed to what the page shows. */
export interface CiRun {
	id: number;
	/** The workflow's name, such as "CI". */
	workflow: string;
	/** The commit or PR title GitHub shows for it. */
	title: string;
	branch: string | null;
	sha: string;
	/** push, pull_request, workflow_dispatch... */
	event: string;
	/** queued, in_progress, completed... */
	status: string;
	/** success, failure, cancelled, skipped... once completed. */
	conclusion: string | null;
	runNumber: number;
	url: string;
	startedAt: string;
	updatedAt: string;
}

export interface Release {
	tag: string;
	/** The commit it was built from, when GitHub says. */
	sha: string | null;
	title: string;
	url: string;
	publishedAt: string | null;
}

export interface RepoPipeline {
	/** "bot" for the bot, "dashboard" for the dashboard. */
	key: "bot" | "dashboard";
	repo: string;
	url: string;
	runs: CiRun[];
	releases: Release[];
	/** The newest `build-N` release: the one hosts deploy. */
	latest: Release | null;
	fetchedAt: string | null;
	/** Why GitHub could not be read, when it could not. */
	error: string | null;
}

/** Turns GitHub's workflow run objects into rows, skipping anything odd. */
export function toRuns(body: unknown): CiRun[] {
	const runs = (body as { workflow_runs?: unknown })?.workflow_runs;
	if (!Array.isArray(runs)) return [];
	const out: CiRun[] = [];
	for (const r of runs as Record<string, unknown>[]) {
		if (typeof r?.id !== "number" || typeof r.head_sha !== "string") continue;
		out.push({
			id: r.id,
			workflow: String(r.name ?? "workflow"),
			title: String(r.display_title ?? ""),
			branch: typeof r.head_branch === "string" ? r.head_branch : null,
			sha: r.head_sha,
			event: String(r.event ?? ""),
			status: String(r.status ?? ""),
			conclusion: typeof r.conclusion === "string" ? r.conclusion : null,
			runNumber: Number(r.run_number ?? 0),
			url: String(r.html_url ?? ""),
			startedAt: String(r.run_started_at ?? r.created_at ?? ""),
			updatedAt: String(r.updated_at ?? ""),
		});
	}
	return out;
}

const SHA = /^[0-9a-f]{40}$/;

/** Turns GitHub's release objects into rows, newest build first, drafts left out. */
export function toReleases(body: unknown): Release[] {
	if (!Array.isArray(body)) return [];
	const out: Release[] = [];
	for (const r of body as Record<string, unknown>[]) {
		if (typeof r?.tag_name !== "string" || r.draft === true) continue;
		const target = typeof r.target_commitish === "string" ? r.target_commitish : "";
		out.push({
			tag: r.tag_name,
			sha: SHA.test(target) ? target : null,
			title: String(r.name ?? r.tag_name),
			url: String(r.html_url ?? ""),
			publishedAt: typeof r.published_at === "string" ? r.published_at : null,
		});
	}
	return out.sort((a, b) => buildNumber(b.tag) - buildNumber(a.tag));
}

/** N in `build-N`, or -1 for any other tag. */
export function buildNumber(tag: string): number {
	const match = /^build-(\d+)$/.exec(tag);
	return match ? Number(match[1]) : -1;
}

/** The release hosts deploy: CI keeps "latest" on the highest `build-N`. */
export function latestBuild(releases: Release[]): Release | null {
	return releases.find((r) => buildNumber(r.tag) >= 0) ?? null;
}

/**
 * How far `sha` is behind the newest build: 0 when it is the newest, N when
 * N newer builds came out since, null when it is not among the releases read
 * (older than the page, or never released, such as a hand-made checkout).
 */
export function releasesBehind(sha: string | null, releases: Release[]): number | null {
	if (!sha) return null;
	const builds = releases.filter((r) => buildNumber(r.tag) >= 0);
	const index = builds.findIndex((r) => r.sha === sha);
	return index === -1 ? null : index;
}

/** A check asked for this long ago and not yet picked up is called stuck. */
export const CHECK_STUCK_MS = 60_000;

/** The bot's own deploy: what runs, what waits, and what happened lately. */
export function botDeploy(input: {
	now: number;
	state: DeployState | null;
	runningSha: string | null;
	releases: Release[];
	history: DeployEvent[];
	supervised: boolean;
	autoUpgrade: boolean;
}) {
	const { now, state, runningSha, releases } = input;
	const requested = state?.checkRequested ? Date.parse(state.checkRequested) : Number.NaN;
	return {
		supervised: input.supervised,
		autoUpgrade: input.autoUpgrade,
		running: {
			sha: runningSha,
			appliedAt: state?.applied?.appliedAt ?? null,
			previous: state?.previous?.sha ?? null,
			nativeSha: state?.native?.sha ?? null,
			/** Set when the source was pulled by hand past `sha`, whose built code still runs. */
			handPulled: handPulled(state),
		},
		latest: latestBuild(releases),
		behind: releasesBehind(runningSha, releases),
		pending: state?.pending ?? null,
		staging: state?.staging ?? null,
		failed: standingFailure(state),
		nativeStaged: state?.nativeStaged ? { sha: state.nativeStaged.sha } : null,
		lastCheck: state?.lastCheck ?? null,
		checkRequested: Number.isNaN(requested)
			? null
			: {
					at: state?.checkRequested ?? "",
					// An older supervisor never clears it: say so rather than spin.
					stuck: now - requested > CHECK_STUCK_MS,
				},
		history: input.history,
	};
}

export type BotDeploy = ReturnType<typeof botDeploy>;

/**
 * The dashboard's deploy, when the supervisor runs it (AMHRA_DASHBOARD_DIR,
 * which the bot inherits from the supervisor). `managed` false means it is
 * started and updated by hand.
 */
export function dashboardDeploy(input: {
	state: DeployState | null;
	managed: boolean;
	releases: Release[];
}) {
	const d = input.state?.dashboard;
	const sha = d?.applied?.sha ?? null;
	return {
		managed: input.managed,
		running: { sha, appliedAt: d?.applied?.appliedAt ?? null, previous: d?.previous?.sha ?? null },
		latest: latestBuild(input.releases),
		behind: releasesBehind(sha, input.releases),
		staging: d?.staging ?? null,
		failed: standingFailure(d),
		lastCheck: d?.lastCheck ?? null,
	};
}

export type DashboardDeploy = ReturnType<typeof dashboardDeploy>;
