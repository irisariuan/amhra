import { privacyChoices } from "./privacyChoices";
import {
	PRIVACY_DEFAULTS,
	PRIVACY_OPTIONS,
	type PrivacyChoices,
	type PrivacyOption,
	resolveChoices,
	topCommands,
	turnedOff,
} from "./privacyPlan";
import { logger } from "./log/logger";
import { forgetUsage, pruneUsage, usageOf } from "./usageHistory";
import { replaceUserSetting, userSetting } from "./userSetting";
import { forgetListens, listensOf } from "./voice/listenHistory";
import { forgetVoiceMemory } from "./voice/voiceCommands";
import { clipKeepDays, clipsOf, forgetClips, sweepClips, syncClipConsent } from "./voice/wakeClips";
import { collectsWakeClips, voiceCommandsAllowed } from "./voice/voiceSetting";
import { isAmhraUser, voiceUsersChanged } from "./agreement";
import { readSetting } from "./setting";
import { forgetLinks, saidOf } from "./songLinks";
import { forgetModLog, modLogOf, pruneModLog } from "./modLog";
import { sweepConsoleFile } from "./log/consoleFile";
import { pruneLogs } from "./log/prune";

const log = logger("data");

/**
 * What each person lets the bot keep about them, and the means to see it,
 * take it away and delete it: what `/privacy` and the dashboard's Privacy tab
 * call. The choices and their defaults are in lib/privacyPlan.ts.
 */

/** What can be forgotten at once: one kind of data, or all of it. */
export type ForgetTarget = "listenHistory" | "usageHistory" | "wakeClips" | "all";
export const FORGET_TARGETS: ForgetTarget[] = ["listenHistory", "usageHistory", "wakeClips", "all"];

/** How much of each kind was deleted. */
export interface Forgotten {
	listens: number;
	uses: number;
	clips: number;
	/** Moderation log entries about them, deleted with everything else */
	modLog?: number;
	/** Videos they linked to a song or reported a link of, deleted with everything else */
	songLinks?: number;
}

/** Delete what was kept about them. Their choices stay as they are. */
export function forget(userId: string, what: ForgetTarget): Forgotten {
	const all = what === "all";
	return {
		listens: all || what === "listenHistory" ? forgetListens(userId) : 0,
		uses: all || what === "usageHistory" ? forgetUsage(userId) : 0,
		clips: all || what === "wakeClips" ? forgetClips(userId) : 0,
		...(all ? { modLog: forgetModLog(userId), songLinks: forgetLinks(userId) } : {}),
	};
}

/**
 * Forget everything about them and their other choices too: what `/privacy
 * delete-account` does on the bot's side. Their settings go, except what they
 * turned off: deleting an account must never turn collection back on. Like
 * `forget(userId, "all")`, it deletes the moderation log entries about them.
 * Lines in the bot's log go within 30 days.
 */
export function forgetPerson(userId: string): Forgotten {
	const deleted = forget(userId, "all");
	forgetVoiceMemory(userId);
	const off = Object.fromEntries(
		Object.entries(userSetting(userId)?.privacy ?? {}).filter(([, on]) => on === false),
	);
	replaceUserSetting(userId, Object.keys(off).length ? { privacy: off } : {});
	// They are no longer an Amhra user: the sidecars stop hearing them now
	voiceUsersChanged();
	// Their clip choice may have changed with the rest; tell the sidecar
	syncClipConsent();
	return deleted;
}

/**
 * Change their choices. Turning something off also deletes what it kept, so
 * off always means nothing is kept. Returns the choices now, and what was
 * deleted.
 */
export function setPrivacy(userId: string, change: Partial<PrivacyChoices>, unset: PrivacyOption[] = []) {
	const before = privacyChoices(userId);
	const clean: Partial<PrivacyChoices> = {};
	for (const option of PRIVACY_OPTIONS) {
		if (typeof change[option] === "boolean") clean[option] = change[option];
	}
	const saved: Partial<PrivacyChoices> = { ...userSetting(userId).privacy, ...clean };
	for (const option of unset) delete saved[option];
	const { privacy: _old, ...rest } = userSetting(userId);
	replaceUserSetting(userId, Object.keys(saved).length ? { ...rest, privacy: saved } : rest);
	const after = privacyChoices(userId);
	// A key both set and unset ends at the default, not at the value sent
	for (const option of unset) delete clean[option];
	// Back to a default that is off counts as turning it off.
	for (const option of unset) {
		if (!(option in clean) && !after[option]) clean[option] = false;
	}
	// Stop the sidecar saving before deleting, so no clip lands between.
	if (after.wakeClips !== before.wakeClips) syncClipConsent();
	// Stop hearing them, or start, at once; clips follow who is heard.
	if (after.voiceCommands !== before.voiceCommands) voiceUsersChanged();
	const deleted: Forgotten = { listens: 0, uses: 0, clips: 0 };
	for (const option of turnedOff(clean)) {
		if (option === "listenHistory") deleted.listens = forgetListens(userId);
		if (option === "usageHistory") deleted.uses = forgetUsage(userId);
		if (option === "wakeClips") deleted.clips = forgetClips(userId);
		if (option === "voiceMemory") forgetVoiceMemory(userId);
	}
	return { choices: privacyChoices(userId), deleted };
}

/**
 * Their choices and how much is kept of each kind, for `/privacy show` and
 * the dashboard.
 */
export function privacyReport(userId: string) {
	const setting = readSetting();
	const uses = usageOf(userId);
	return {
		choices: privacyChoices(userId),
		/** The choices they made; the rest show the default. */
		chosen: PRIVACY_OPTIONS.filter((option) => typeof userSetting(userId).privacy?.[option] === "boolean"),
		defaults: PRIVACY_DEFAULTS,
		/** Whether they agreed to the terms; until they do, voice commands are off whatever their choice. */
		agreed: isAmhraUser(userId),
		/** Whether the owner allows each at all; off means the choice does nothing. */
		available: {
			voiceCommands: voiceCommandsAllowed(setting),
			listenHistory: true,
			usageHistory: true,
			wakeClips: collectsWakeClips(setting),
			transcriptLogs: setting.VOICE_LOG_TRANSCRIPTS === true,
			voiceMemory: true,
			chatContext: setting.MENTION_COMMANDS !== false && setting.MENTION_CHAT_CONTEXT !== false,
		} satisfies Record<PrivacyOption, boolean>,
		stored: {
			listens: listensOf(userId).length,
			uses: uses.length,
			clips: clipsOf(userId),
		},
		topCommands: topCommands(uses),
		clipKeepDays: clipKeepDays(setting),
	};
}

/** Everything kept about them, as one object, for `/privacy export`. */
export function exportUserData(userId: string, now = Date.now()) {
	const setting = userSetting(userId);
	return {
		userId,
		exportedAt: new Date(now).toISOString(),
		choices: resolveChoices(setting.privacy),
		settings: { ...setting, privacy: undefined },
		listenHistory: listensOf(userId),
		usageHistory: usageOf(userId, now),
		wakeClips: clipsOf(userId),
		/** What the servers' moderation logs note about them (lib/modLog.ts), kept 30 days */
		moderationLog: modLogOf(userId, now),
		/** Which song they linked a video to, or said it is not (lib/songLinks.ts) */
		songLinks: saidOf(userId),
	};
}

const SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;
let sweeping: ReturnType<typeof setInterval> | null = null;

/**
 * Delete what is past its keep, now and every six hours: wake clips after
 * `VOICE_WAKE_CLIP_DAYS` (90 unless set), command use after 90 days, log
 * lines and moderation log entries after 30 days, launchd's file of console output included.
 */
export function startPrivacySweeps() {
	if (sweeping) return;
	const sweep = () => {
		try {
			const deleted = sweepClips();
			if (deleted) log.info(`Deleted ${deleted} wake clips past their keep or no longer agreed to`);
			pruneUsage();
			pruneModLog();
			pruneLogs().catch((error) => log.warn("Log sweep failed", { error }));
			void sweepConsoleFile();
		} catch (error) {
			log.warn("Privacy sweep failed", { error });
		}
	};
	sweep();
	sweeping = setInterval(sweep, SWEEP_EVERY_MS);
	sweeping.unref?.();
}
