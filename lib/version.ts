import { execFileSync } from "node:child_process";
import { checkoutSha } from "./checkoutSha";
import { type DeployState, readDeployState } from "./deploy";
import { readDeployHistory } from "./deployHistory";

/**
 * The one way a version is written, wherever one is shown (/version, the log,
 * the supervisor's messages, the dashboard): the release CI published and the
 * commit it was built from, `build-290 (3d416d2)`, as GitHub titles the
 * release. A commit without a release is just `3d416d2`.
 *
 * Imports nothing from the bot itself: the supervisor uses it too.
 */

/** The commit whose build runs: the last apply, or the checkout without a supervisor. */
export function runningSha(state = readDeployState()): string | null {
	return state?.applied?.sha ?? checkoutSha();
}

let gitTags: Map<string, string> | undefined;

/** The checkout's own `build-N` tags by commit. Read once: newer ones are in the deploy history. */
function checkoutTags(): Map<string, string> {
	if (gitTags) return gitTags;
	gitTags = new Map();
	try {
		// %(*objectname) is the commit an annotated tag points at.
		const out = execFileSync(
			"git",
			["for-each-ref", "--format=%(refname:short) %(objectname) %(*objectname)", "refs/tags/build-*"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 },
		);
		for (const line of out.split("\n")) {
			const [tag, object, commit] = line.split(" ");
			if (tag && object) gitTags.set(commit || object, tag);
		}
	} catch {
		// Not a git checkout: the history still knows what was deployed here.
	}
	return gitTags;
}

/** The release of each of these commits, as commit to tag. Commits without one are left out. */
export function buildTags(shas: Iterable<string | null | undefined>): Record<string, string> {
	const wanted = new Set([...shas].filter((sha): sha is string => Boolean(sha)));
	const found: Record<string, string> = {};
	if (wanted.size === 0) return found;
	const note = (sha?: string, tag?: string) => {
		if (sha && tag && wanted.has(sha)) found[sha] ??= tag;
	};
	const state = readDeployState();
	note(state?.pending?.sha, state?.pending?.tag);
	note(state?.staging?.sha, state?.staging?.tag);
	note(state?.dashboard?.staging?.sha, state?.dashboard?.staging?.tag);
	for (const event of readDeployHistory(Number.MAX_SAFE_INTEGER)) note(event.sha, event.tag);
	for (const sha of wanted) note(sha, checkoutTags().get(sha));
	return found;
}

/** The releases of every commit the deploy state speaks of, and of `more`, for the dashboard. */
export function deployBuilds(
	state: DeployState | null,
	more: Iterable<string | null | undefined> = [],
): Record<string, string> {
	const d = state?.dashboard;
	return buildTags([
		runningSha(state),
		state?.previous?.sha,
		state?.native?.sha,
		state?.nativeStaged?.sha,
		state?.liveHead?.sha,
		state?.pending?.sha,
		state?.staging?.sha,
		state?.failed?.sha,
		d?.applied?.sha,
		d?.previous?.sha,
		d?.staging?.sha,
		d?.failed?.sha,
		...more,
	]);
}

/** A version as people read it. Pass `tag` when it is already known. */
export function versionLabel(sha: string | null | undefined, tag?: string): string {
	if (!sha) return "an unknown version";
	const build = tag ?? buildTags([sha])[sha];
	return build ? `${build} (${sha.slice(0, 7)})` : sha.slice(0, 7);
}
