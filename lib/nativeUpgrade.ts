import { join } from "node:path";
import { type NativeBuild, readDeployState, stagedNative, updateDeployState } from "./deploy";
import { recordDeployEvent } from "./deployHistory";
import { logger } from "./log/logger";
import { readSetting } from "./setting";
import { versionLabel } from "./version";
import { runningSidecar } from "./voice/sidecar";

const log = logger("update");

/**
 * Moving the Rust voice binary to a new build one server at a time.
 *
 * The supervisor stages a release's binaries on their own when they can run
 * under the code running now (scripts/deploy/stage.ts, `nativeFits`). This
 * starts the new sidecar beside the old one: servers that join voice from then
 * on use it, servers already in voice stay on the old one until they leave,
 * and the old one stops when it has none left (voice/sidecarPool.ts). The
 * TypeScript side still waits for every server to be quiet (autoUpgrade.ts).
 *
 * Both sidecars run side by side while servers move, so with large voice
 * models loaded the memory they take doubles for that time.
 * `VOICE_UPGRADE_PER_SERVER: false` turns this off; the binaries then change
 * with the rest of the release.
 */

export function perServerVoiceUpgrade(): boolean {
	return readSetting().VOICE_UPGRADE_PER_SERVER !== false;
}

let trying = false;

/** Times each staged build has timed out starting. */
const slowStarts = new Map<string, number>();
const MAX_SLOW_STARTS = 3;

/** A new build that exits within this long of the switch is backed out. */
export const NATIVE_PROBATION_MS = 10 * 60_000;

/**
 * Watches the build just switched to. If it exits during probation, the
 * servers go back to the build before it, and the deploy state forgets it so
 * it is not tried again (the full apply still brings its binaries).
 */
function watchNewBuild(
	pool: NonNullable<ReturnType<typeof runningSidecar>>,
	staged: NativeBuild,
	newBinary: string,
	previousBinary: string,
	previousNative: NativeBuild | undefined,
) {
	const onExit = (binary: string) => {
		if (binary !== newBinary) return;
		stop();
		log.warn(`The Rust binaries of ${versionLabel(staged.sha)} fell over; going back to the ones before`);
		void pool
			.upgradeTo(previousBinary)
			.then((outcome) => {
				if (outcome !== "upgraded") {
					log.error(`Could not go back to the old Rust binaries (${outcome})`);
					return;
				}
				updateDeployState((s) => (s.native?.sha === staged.sha ? { ...s, native: previousNative } : s));
				recordDeployEvent({ kind: "native-reverted", sha: previousNative?.sha, from: staged.sha });
			})
			.catch((error) => log.error("Going back to the old Rust binaries failed", { error }));
	};
	const timer = setTimeout(() => stop(), NATIVE_PROBATION_MS);
	timer.unref?.();
	function stop() {
		clearTimeout(timer);
		pool.off("currentExited", onExit);
	}
	pool.on("currentExited", onExit);
}

/** One step: switch to a staged build if there is one. Safe to call often. */
export async function sweepNativeUpgrade(): Promise<void> {
	if (trying || !perServerVoiceUpgrade()) return;
	const staged = stagedNative();
	if (!staged) return;
	// With no sidecar running nothing would test the new build first: it
	// stays staged until one runs, or the full apply takes it.
	const pool = runningSidecar();
	if (!pool) return;
	trying = true;
	try {
		const previousBinary = pool.currentBinary;
		const previousNative = readDeployState()?.native;
		const newBinary = join(staged.dir, "amhra-sidecar");
		const outcome = await pool.upgradeTo(newBinary);
		if (outcome === "upgraded") watchNewBuild(pool, staged, newBinary, previousBinary, previousNative);
		if (outcome === "upgraded" || outcome === "same") {
			// From here amhra-fetch runs the new build too, and a restart
			// starts the sidecar on it (voice/nativeBinary.ts).
			updateDeployState((s) => ({
				...s,
				native: staged,
				// Kept on disk while the new one is on probation (stage.ts).
				...(outcome === "upgraded" ? { previousNative: s.native } : {}),
				// A newer build may have been staged while this one started.
				nativeStaged: s.nativeStaged?.sha === staged.sha ? undefined : s.nativeStaged,
			}));
			log.info(`Rust binaries now ${versionLabel(staged.sha)} for every server that joins voice from now on`);
			if (outcome === "upgraded") {
				recordDeployEvent({ kind: "native-switched", sha: staged.sha, from: previousNative?.sha ?? staged.basedOn });
			}
		} else if (outcome === "slow") {
			// One slow start (models loading on a busy machine) is not enough
			// to throw the build away: it is tried a few times first.
			slowStarts.set(staged.sha, (slowStarts.get(staged.sha) ?? 0) + 1);
			if ((slowStarts.get(staged.sha) ?? 0) >= MAX_SLOW_STARTS) {
				updateDeployState((s) => (s.nativeStaged?.sha === staged.sha ? { ...s, nativeStaged: undefined } : s));
				log.warn(`The Rust binaries of ${versionLabel(staged.sha)} were too slow to start ${MAX_SLOW_STARTS} times; they wait for the full upgrade`);
				recordDeployEvent({ kind: "native-refused", sha: staged.sha, detail: "too slow to start" });
			}
		} else if (outcome === "refused") {
			// Only this build: a newer one may have been staged meanwhile.
			updateDeployState((s) => (s.nativeStaged?.sha === staged.sha ? { ...s, nativeStaged: undefined } : s));
			log.warn(`The Rust binaries of ${versionLabel(staged.sha)} would not start here; they wait for the full upgrade`);
			recordDeployEvent({ kind: "native-refused", sha: staged.sha, detail: "would not start" });
		}
	} catch (error) {
		log.error("Switching the Rust binaries failed", { error });
	} finally {
		trying = false;
	}
}
