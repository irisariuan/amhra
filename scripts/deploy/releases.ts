import type { DeployState } from "../../lib/deploy";

/**
 * Reading the releases CI publishes, and deciding which one to stage.
 *
 * CI's release job (.github/workflows/ci.yml) runs only on a push to main and
 * only after every other job passed, so a release existing is the proof that
 * its commit passed. Each one carries a `release.json` naming the commit and
 * the SHA-256 of every file attached to it, which is checked before anything
 * downloaded is used.
 */

export const MANIFEST_NAME = "release.json";

export interface ReleaseManifest {
	/** The commit on main the release was built from. */
	sha: string;
	/** First line of its commit message. */
	subject: string;
	/** The release's tag, such as `build-42`. */
	tag: string;
	/** The CI run that built it. */
	run: string;
	builtAt: string;
	/** File name to SHA-256, hex, for every other file on the release. */
	assets: Record<string, string>;
}

export interface GithubAsset {
	name: string;
	browser_download_url: string;
}

export interface GithubRelease {
	tag_name: string;
	assets: GithubAsset[];
}

/**
 * The prebuilt Rust binaries for this machine. CI builds them for the
 * platforms in its `native` job; anything else builds them from source.
 */
export function nativeAssetName(
	platform: string = process.platform,
	arch: string = process.arch,
): string {
	return `amhra-native-${platform}-${arch}.tar.gz`;
}

export function isManifest(value: unknown): value is ReleaseManifest {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Record<string, unknown>;
	return (
		typeof v.sha === "string" &&
		/^[0-9a-f]{40}$/.test(v.sha) &&
		typeof v.subject === "string" &&
		typeof v.tag === "string" &&
		typeof v.assets === "object" &&
		v.assets !== null &&
		Object.values(v.assets).every(
			(hash) => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash),
		)
	);
}

export type StageDecision =
	| { stage: true }
	| {
			stage: false;
			reason: "running" | "staged" | "failed";
	  };

/** Whether a release is new to this host. */
export function decideStage(
	state: DeployState | null,
	manifest: ReleaseManifest,
): StageDecision {
	if (state?.applied?.sha === manifest.sha) return { stage: false, reason: "running" };
	if (state?.pending?.sha === manifest.sha) return { stage: false, reason: "staged" };
	// A release that failed here once fails again: the next one gets a go.
	if (state?.failed?.sha === manifest.sha) return { stage: false, reason: "failed" };
	return { stage: true };
}

function headers(): Record<string, string> {
	const h: Record<string, string> = {
		Accept: "application/vnd.github+json",
		"User-Agent": "amhra-deploy",
	};
	// Only needed for a private fork, or to get past the anonymous rate limit.
	const token = process.env.AMHRA_GITHUB_TOKEN;
	if (token) h.Authorization = `Bearer ${token}`;
	return h;
}

/**
 * How long one GitHub call may take, body included. Without a limit a hung
 * connection blocks the supervisor's queue (and with it applies and rollbacks)
 * for good. A timeout throws, so the check fails and the next one tries again.
 */
export const API_TIMEOUT_MS = 30_000;
export const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

/** The newest release, or null when the repository has none yet. */
export async function latestRelease(repo: string): Promise<GithubRelease | null> {
	const response = await fetch(
		`https://api.github.com/repos/${repo}/releases/latest`,
		{ headers: headers(), signal: AbortSignal.timeout(API_TIMEOUT_MS) },
	);
	if (response.status === 404) return null;
	if (!response.ok) {
		throw new Error(`GitHub answered ${response.status} for the latest release`);
	}
	return (await response.json()) as GithubRelease;
}

export async function download(
	asset: GithubAsset,
	timeoutMs = DOWNLOAD_TIMEOUT_MS,
): Promise<Uint8Array> {
	const response = await fetch(asset.browser_download_url, {
		headers: { ...headers(), Accept: "application/octet-stream" },
		redirect: "follow",
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!response.ok) {
		throw new Error(`Downloading ${asset.name} failed: ${response.status}`);
	}
	return new Uint8Array(await response.arrayBuffer());
}

export async function readManifest(
	release: GithubRelease,
): Promise<ReleaseManifest> {
	const asset = release.assets.find((a) => a.name === MANIFEST_NAME);
	if (!asset) throw new Error(`${release.tag_name} has no ${MANIFEST_NAME}`);
	const parsed: unknown = JSON.parse(
		// A few hundred bytes: held to the API limit, not the archive one.
		new TextDecoder().decode(await download(asset, API_TIMEOUT_MS)),
	);
	if (!isManifest(parsed)) {
		throw new Error(`${release.tag_name}'s ${MANIFEST_NAME} is not one CI wrote`);
	}
	return parsed;
}
