import { existsSync } from "node:fs";
import { join } from "node:path";
import { activeNative } from "../deploy";
import { type Setting, readSetting } from "../setting";

/**
 * Finding one of the Rust binaries. They live in the cargo build output unless
 * a setting overrides the path, and are only usable once that path exists.
 */
export interface NativeBinary {
	/** Where it should be, whether or not anything is there. */
	path(): string;
	/** Whether it is actually there to run. */
	available(): boolean;
}

export function nativeBinary(
	override: (setting: Setting) => string | undefined,
	// The cargo target directory is shared by the whole workspace, so only the
	// crate's own name differs between them.
	crate: string,
): NativeBinary {
	// A newer build the deploy loop switched to without restarting the bot
	// (lib/nativeUpgrade.ts) wins over the one in the checkout, as long as it
	// was made for the code running now.
	const path = () =>
		override(readSetting()) ??
		activeNativePath(crate) ??
		`${process.cwd()}/rust/target/release/${crate}`;
	return {
		path,
		available: () => existsSync(path()),
	};
}

function activeNativePath(crate: string): string | null {
	const active = activeNative();
	if (!active) return null;
	const path = join(active.dir, crate);
	return existsSync(path) ? path : null;
}
