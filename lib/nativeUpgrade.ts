import { join } from "node:path";
import { stagedNative, updateDeployState } from "./deploy";
import { dcb, globalApp } from "./misc";
import { readSetting } from "./setting";
import { runningSidecar } from "./voice/sidecar";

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
		const outcome = await pool.upgradeTo(join(staged.dir, "amhra-sidecar"));
		if (outcome === "upgraded" || outcome === "same") {
			// From here amhra-fetch runs the new build too, and a restart
			// starts the sidecar on it (voice/nativeBinary.ts).
			updateDeployState((s) => ({
				...s,
				native: staged,
				// A newer build may have been staged while this one started.
				nativeStaged: s.nativeStaged?.sha === staged.sha ? undefined : s.nativeStaged,
			}));
			dcb.log(`Rust binaries now ${staged.sha.slice(0, 7)} for every server that joins voice from now on`);
		} else if (outcome === "refused") {
			updateDeployState((s) => ({ ...s, nativeStaged: undefined }));
			globalApp.warn(`The Rust binaries of ${staged.sha.slice(0, 7)} would not start here; they wait for the full upgrade`);
		}
	} catch (error) {
		globalApp.err("Switching the Rust binaries failed:", error);
	} finally {
		trying = false;
	}
}
