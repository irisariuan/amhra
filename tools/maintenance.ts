import { readDeployState, statePath } from "../lib/deploy";
import { cancelScheduled, describe, endNow, local } from "../lib/maintenanceHost";

/**
 * Maintenance from the bot's own computer, for when the dashboard cannot be
 * used: while the bot is offline for maintenance, nobody can sign in (sign-in
 * goes through the bot), so the dashboard cannot end it.
 *
 *   bun tools/maintenance.ts          # what is going on
 *   bun tools/maintenance.ts end      # end the window under way; the bot starts within 10 s
 *   bun tools/maintenance.ts cancel   # drop the one-off window scheduled from the dashboard
 *
 * It only edits the deploy state file (AMHRA_DEPLOY_STATE, ~/.amhra/state.json
 * by default), under the same lock the bot and the supervisor use. Run it as
 * the user the supervisor runs as, so it finds the same file. Whoever can run
 * it can already stop or start the bot, so it asks for nothing more.
 */

function main() {
	const command = process.argv[2] ?? "status";
	console.log(`State file: ${statePath()}`);
	switch (command) {
		case "status":
			for (const line of describe(readDeployState())) console.log(line);
			return;
		case "end": {
			const ended = endNow();
			if (ended === null) {
				console.log("Not offline for maintenance; nothing to end.");
				return;
			}
			console.log(`Ended the maintenance window early (it was to end at ${local(ended)}).`);
			console.log("The supervisor starts the bot within about 10 seconds.");
			return;
		}
		case "cancel": {
			const cancelled = cancelScheduled();
			console.log(
				cancelled === "scheduled"
					? "Cancelled the scheduled one-off window."
					: cancelled === "over"
						? "The one-off window had already ended; removed what was left of it."
						: "No one-off window was scheduled.",
			);
			return;
		}
		default:
			console.error("Usage: bun tools/maintenance.ts [status|end|cancel]");
			process.exit(1);
	}
}

main();
