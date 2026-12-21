import { type DeployState, readDeployState, updateDeployState } from "./deploy";

/**
 * Ending maintenance from the bot's own computer (tools/maintenance.ts), for
 * when sign-in, and so the dashboard, is down with the bot.
 */

const when = (iso: string | undefined) => {
	const at = Date.parse(iso ?? "");
	return Number.isNaN(at) ? null : at;
};

export const local = (at: number) => new Date(at).toLocaleString();

export function describe(state: DeployState | null, now = Date.now()): string[] {
	const lines: string[] = [];
	const until = when(state?.maintenanceUntil);
	if (until !== null && until > now) {
		lines.push(`Offline for maintenance until ${local(until)} (${Math.ceil((until - now) / 60_000)} min left).`);
		lines.push("End it now with: bun tools/maintenance.ts end");
	} else {
		lines.push("Not offline for maintenance.");
	}
	const once = state?.maintenance;
	const start = when(once?.start);
	if (once && start !== null && start + once.minutes * 60_000 > now) {
		const reason = once.reason ? ` (${once.reason})` : "";
		lines.push(`One-off window scheduled at ${local(start)} for ${once.minutes} min${reason}.`);
		lines.push("Cancel it with: bun tools/maintenance.ts cancel");
	}
	return lines;
}

/** Ends the window under way. Returns its old end, or null when there was none. */
export function endNow(now = Date.now()): number | null {
	// Nothing to end: leave the file alone (it may not even be the bot's).
	const current = when(readDeployState()?.maintenanceUntil);
	if (current === null || current <= now) return null;
	let ended: number | null = null;
	updateDeployState((s) => {
		const until = when(s.maintenanceUntil);
		if (until === null || until <= now) return s;
		ended = until;
		return {
			...s,
			maintenanceUntil: undefined,
			// So the bot, starting inside the window's time, stays online.
			maintenanceEndedEarly: new Date(until).toISOString(),
		};
	});
	return ended;
}

/**
 * Drops the scheduled one-off window. Returns "scheduled" when one was still
 * to come or under way, "over" when only a leftover whose time had passed was
 * removed, and null when there was none.
 */
export function cancelScheduled(now = Date.now()): "scheduled" | "over" | null {
	if (!readDeployState()?.maintenance) return null;
	let had: "scheduled" | "over" | null = null;
	updateDeployState((s) => {
		const once = s.maintenance;
		if (!once) return s;
		const start = when(once.start);
		had = start !== null && start + once.minutes * 60_000 > now ? "scheduled" : "over";
		return { ...s, maintenance: undefined };
	});
	return had;
}
