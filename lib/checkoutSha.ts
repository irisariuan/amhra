import { execFileSync } from "node:child_process";

let gitSha: string | null | undefined;

/**
 * The checkout's commit, for a bot not run under the supervisor. Read once.
 * In a module of its own so lib/pipeline.ts can use it without loading the
 * whole bot (lib/server/status.ts pulls in the voice code).
 */
export function checkoutSha(): string | null {
	if (gitSha !== undefined) return gitSha;
	try {
		gitSha = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: process.cwd(),
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2000,
		}).trim();
	} catch {
		gitSha = null;
	}
	return gitSha;
}
