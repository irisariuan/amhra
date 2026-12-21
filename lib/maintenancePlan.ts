import type { OneOffWindow } from "./deploy";

/**
 * When the bot goes offline on purpose to update itself.
 *
 * A window is a stretch of time the bot is off. Before it starts, servers
 * where the bot is in use are told; at the start, the bot goes offline, the
 * supervisor puts in the newest release, and the bot comes back when the
 * window ends. Windows come from two places: a repeating one in the settings
 * (`MAINTENANCE_*`), and one-off windows an admin schedules from the dashboard.
 *
 * Kept apart from Discord so the times can be tested as plain numbers.
 */

export interface RepeatingWindow {
	/** Local start time, "HH:MM", 24-hour. */
	time: string;
	/** IANA time zone the time is in, such as "Asia/Hong_Kong". UTC if unset. */
	timezone?: string;
	/** Days of the week it runs on, 0 for Sunday. Every day if unset. */
	days?: number[];
	/** How long the bot stays off. */
	minutes: number;
	/** How long before the start servers are told. 10 if unset. */
	announceMinutes?: number;
	/**
	 * Skip the window when there is nothing new to put in. On unless set to
	 * false: a repeating window that only restarts is downtime for nothing.
	 */
	onlyWithUpdate?: boolean;
}

export interface Window {
	start: number;
	end: number;
	kind: "once" | "repeating";
	reason?: string;
	/** For a repeating window: skip it when nothing is staged. */
	onlyWithUpdate: boolean;
	announceMs: number;
}

export const DEFAULT_ANNOUNCE_MINUTES = 10;
export const DEFAULT_MINUTES = 15;

/** Day names as the settings take them, in getUTCDay order. */
export const MAINTENANCE_DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type MaintenanceDay = (typeof MAINTENANCE_DAYS)[number];

/** The flat settings, as the dashboard edits them, read as one window. */
export function windowFromSettings(setting: {
	MAINTENANCE_TIME?: string;
	MAINTENANCE_TIMEZONE?: string;
	MAINTENANCE_DAYS?: MaintenanceDay[];
	MAINTENANCE_MINUTES?: number;
	MAINTENANCE_ANNOUNCE_MINUTES?: number;
	MAINTENANCE_ONLY_WITH_UPDATE?: boolean;
}): RepeatingWindow | undefined {
	if (!setting.MAINTENANCE_TIME?.trim()) return undefined;
	const days = (setting.MAINTENANCE_DAYS ?? [])
		.map((day) => MAINTENANCE_DAYS.indexOf(day))
		.filter((n) => n >= 0);
	return {
		time: setting.MAINTENANCE_TIME,
		timezone: setting.MAINTENANCE_TIMEZONE?.trim() || undefined,
		days: days.length ? days : undefined,
		minutes: setting.MAINTENANCE_MINUTES ?? DEFAULT_MINUTES,
		announceMinutes: setting.MAINTENANCE_ANNOUNCE_MINUTES,
		onlyWithUpdate: setting.MAINTENANCE_ONLY_WITH_UPDATE,
	};
}
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Minutes east of UTC that `timezone` is at `at`. */
export function zoneOffsetMinutes(timezone: string, at: number): number {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: timezone,
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	}).formatToParts(new Date(at));
	const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
	const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
	return Math.round((asUtc - Math.floor(at / 1000) * 1000) / MINUTE);
}

export function parseTime(time: string): { hour: number; minute: number } | null {
	const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
	if (!match) return null;
	const hour = Number(match[1]);
	const minute = Number(match[2]);
	if (hour > 23 || minute > 59) return null;
	return { hour, minute };
}

/** The next start of a repeating window whose end is after `now`, or null. */
export function nextRepeating(config: RepeatingWindow, now: number): number | null {
	const time = parseTime(config.time);
	if (!time || !(config.minutes > 0)) return null;
	const zone = config.timezone ?? "UTC";
	const days = config.days?.length ? new Set(config.days) : null;
	const length = config.minutes * MINUTE;
	// From yesterday, so a window that began before now and is still running
	// is found, through eight days ahead, so every weekday is seen.
	for (let d = -1; d <= 8; d++) {
		const probe = now + d * DAY;
		const offset = zoneOffsetMinutes(zone, probe);
		const local = new Date(probe + offset * MINUTE);
		const localMidnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
		if (days && !days.has(local.getUTCDay())) continue;
		const wallClock = localMidnight + (time.hour * 60 + time.minute) * MINUTE;
		// The offset at the start itself, which can differ across a DST change.
		const start = wallClock - zoneOffsetMinutes(zone, wallClock - offset * MINUTE) * MINUTE;
		if (start + length > now) return start;
	}
	return null;
}

/**
 * The window that comes next, or the one under way, from either source.
 * Windows in `handled` are passed over, and so is one not yet started that
 * would be skipped (it waits for an update and `hasUpdate` is false), so a
 * one-off inside it is still announced and started on time.
 */
export function nextWindow(
	oneOff: OneOffWindow | undefined,
	repeating: RepeatingWindow | undefined,
	now: number,
	handled: ReadonlySet<number> = new Set(),
	hasUpdate?: boolean,
): Window | null {
	const found: Window[] = [];
	if (oneOff) {
		const start = Date.parse(oneOff.start);
		const end = start + oneOff.minutes * MINUTE;
		if (!Number.isNaN(start) && end > now) {
			found.push({
				start,
				end,
				kind: "once",
				reason: oneOff.reason,
				onlyWithUpdate: false,
				announceMs: DEFAULT_ANNOUNCE_MINUTES * MINUTE,
			});
		}
	}
	if (repeating) {
		const start = nextRepeating(repeating, now);
		if (start !== null) {
			found.push({
				start,
				end: start + repeating.minutes * MINUTE,
				kind: "repeating",
				onlyWithUpdate: repeating.onlyWithUpdate !== false,
				announceMs: (repeating.announceMinutes ?? DEFAULT_ANNOUNCE_MINUTES) * MINUTE,
			});
		}
	}
	const open = found.filter(
		(w) => !handled.has(w.start) && !(w.onlyWithUpdate && hasUpdate === false && now < w.start),
	);
	open.sort((a, b) => a.start - b.start);
	return open[0] ?? null;
}

export type MaintenanceStep =
	| { action: "none" }
	| { action: "announce"; window: Window }
	| { action: "skip"; window: Window }
	| { action: "begin"; window: Window };

/**
 * What to do now. `announced` and `handled` are the starts already told
 * about and already acted on, so each happens once per window.
 */
export function planMaintenance(
	window: Window | null,
	now: number,
	hasUpdate: boolean,
	announced: Set<number>,
	handled: Set<number>,
): MaintenanceStep {
	if (!window || handled.has(window.start)) return { action: "none" };
	if (now >= window.start) {
		if (window.onlyWithUpdate && !hasUpdate) return { action: "skip", window };
		return { action: "begin", window };
	}
	// Nothing would happen, so nobody is told it will.
	if (window.onlyWithUpdate && !hasUpdate) return { action: "none" };
	if (now >= window.start - window.announceMs && !announced.has(window.start)) {
		return { action: "announce", window };
	}
	return { action: "none" };
}

/**
 * Why the bot, at the start of `window`, stays online instead: "ended" when
 * an admin ended this same window early from the host (tools/maintenance.ts),
 * "restarted" when it already went offline for a window still running and was
 * started again anyway. Only the window that was ended counts as ended, so a
 * new window scheduled after it still goes ahead.
 */
export function stayOnline(
	state: { maintenanceEndedEarly?: string; maintenanceUntil?: string } | null,
	window: Window,
	now: number,
): "ended" | "restarted" | null {
	if (Date.parse(state?.maintenanceEndedEarly ?? "") === window.end) return "ended";
	if (Date.parse(state?.maintenanceUntil ?? "") > now) return "restarted";
	return null;
}
