import { spawn } from "node:child_process";
import { logger } from "../log/logger";

const log = logger("download");

export function updateYtdlpVersion() {
	const proc = spawn("pip3", ["install", "--upgrade", "yt-dlp"], {
		stdio: "inherit",
	});
	return new Promise<void>((resolve, error) => {
		proc.on("exit", (number) => {
			if (number === 0) {
				log.info("yt-dlp is up to date");
				resolve();
			} else {
				log.error(`Could not update yt-dlp (pip exit ${number})`);
				error(number);
			}
		});
	});
}
