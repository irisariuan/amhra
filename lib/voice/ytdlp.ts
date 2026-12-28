import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { logger } from "../log/logger";

const log = logger("download");

// A uv tool has its own Python environment. Installing EJS with the system
// pip leaves that executable unable to handle YouTube's player challenges.
export function updateCommand(path = process.env.PATH ?? ""): [string, string[]] {
	const args = ["--upgrade", "yt-dlp[default]"];
	for (const dir of path.split(delimiter).filter(Boolean)) {
		const candidate = join(dir, "yt-dlp");
		if (!existsSync(candidate)) continue;
		const bin = dirname(realpathSync(candidate));
		if (existsSync(join(bin, "..", "uv-receipt.toml"))) {
			return ["uv", ["pip", "install", "--python", join(bin, "python"), ...args]];
		}
		break;
	}
	return ["pip3", ["install", ...args]];
}

export async function updateYtdlpVersion() {
	try {
		const [command, args] = updateCommand();
		await new Promise<void>((resolve, reject) => {
			const proc = spawn(command, args, { stdio: "inherit" });
			proc.once("error", reject);
			proc.once("close", (code) => {
				if (code === 0) resolve();
				else reject(new Error(`${command} exited with ${code}`));
			});
		});
		log.info("yt-dlp is up to date");
	} catch (error) {
		log.warn(`Could not update yt-dlp, continuing with the installed version: ${error}`);
	}
}
