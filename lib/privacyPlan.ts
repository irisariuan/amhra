/**
 * What the bot may keep about each person, and for how long: the choices
 * behind `/privacy` and the dashboard's Privacy tab. Pure, so it is tested
 * without files; lib/privacy.ts does the reading and deleting.
 *
 * Voice commands are heard only from Amhra users (lib/agreement.ts), and
 * from them until they turn it off.
 *
 * Listen history, usage history and voice clips are on until a person turns
 * them off: the owner chose that (2026-12-12), so radio, stats and the wake
 * model get data from everyone who has not said no. Anyone who never chose
 * counts as on. Voice transcripts in the log stay off until turned on, and
 * voice follow-ups, kept a minute in memory, are on, as is chat context,
 * which is read from Discord when someone tags the bot and never kept.
 */

export const PRIVACY_OPTIONS = [
	"voiceCommands",
	"listenHistory",
	"usageHistory",
	"wakeClips",
	"transcriptLogs",
	"voiceMemory",
	"chatContext",
] as const;
export type PrivacyOption = (typeof PRIVACY_OPTIONS)[number];
export type PrivacyChoices = Record<PrivacyOption, boolean>;

export const PRIVACY_DEFAULTS: PrivacyChoices = {
	/**
	 * The bot hears their voice commands: it listens for its name in what they
	 * say in a voice channel. Only ever for Amhra users, who agreed to the
	 * terms (lib/agreement.ts); for nobody else, whatever this says. On.
	 */
	voiceCommands: true,
	/**
	 * Songs played while they are in the voice channel, kept under their own
	 * name and used by radio mode in every server they listen in. Turned off,
	 * radio still learns from each server's own history, which names nobody.
	 * On.
	 */
	listenHistory: true,
	/**
	 * Which commands they used, when and in which server: shown back to them
	 * as their own stats. Never what they typed or said. On.
	 */
	usageHistory: true,
	/**
	 * The second or so of audio in which the bot heard its name, kept to
	 * train it to hear the name better. On; the listening notice tells
	 * members, and how to turn it off.
	 */
	wakeClips: true,
	/**
	 * Their words after the bot's name may go into the bot's log, where the
	 * owner turned that on to tune the matching. Off.
	 */
	transcriptLogs: false,
	/**
	 * What they asked by voice, or typed when tagging the bot, in the last
	 * minute, so "a bit louder" follows "set the volume to 40". Also lets
	 * the bot read their next chat messages for a minute after it answers
	 * them, untagged (lib/mention/followUps.ts). In memory only. On.
	 */
	voiceMemory: true,
	/**
	 * Their last few messages in a text channel, shown to the owner's
	 * language model when someone tags the bot there, so it follows the
	 * conversation. Read at that moment, never kept. On.
	 */
	chatContext: true,
};

/** Whether turning a choice off also deletes what it kept. */
export const FORGOTTEN_WHEN_OFF: Record<PrivacyOption, boolean> = {
	// Nothing is kept by hearing them; their clips are the wakeClips choice.
	voiceCommands: false,
	listenHistory: true,
	usageHistory: true,
	wakeClips: true,
	// Already written to the log, which is not edited after the fact.
	transcriptLogs: false,
	voiceMemory: true,
	// Nothing is kept: the messages are read from Discord when needed.
	chatContext: false,
};

/** Command use older than this is deleted. */
export const USAGE_KEEP_DAYS = 90;
/** The most command uses kept per person; the oldest go first. */
export const USAGE_MAX_EVENTS = 1000;
/** Wake clips older than this are deleted, unless the owner sets another. */
export const WAKE_CLIP_KEEP_DAYS = 90;
/**
 * Lines in the bot's log files (data/log) older than this are deleted. The
 * privacy policy promises it, so it is not a setting.
 */
export const LOG_KEEP_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Their choices, with the defaults for what they never chose. */
export function resolveChoices(saved: Partial<PrivacyChoices> | undefined): PrivacyChoices {
	const choices = { ...PRIVACY_DEFAULTS };
	for (const option of PRIVACY_OPTIONS) {
		const value = saved?.[option];
		if (typeof value === "boolean") choices[option] = value;
	}
	return choices;
}

/**
 * The choices this change turns off that delete what they kept, even if they
 * were already off: clips from before anyone chose are kept until then.
 */
export function turnedOff(change: Partial<PrivacyChoices>): PrivacyOption[] {
	return PRIVACY_OPTIONS.filter((option) => change[option] === false && FORGOTTEN_WHEN_OFF[option]);
}

export function isPrivacyOption(value: unknown): value is PrivacyOption {
	return typeof value === "string" && (PRIVACY_OPTIONS as readonly string[]).includes(value);
}

/**
 * Whose clip a wake clip is, from the name the sidecar gives it:
 * `<guild>-<user>-<ms>.wav`, or `<guild>-<user>-<ms>-near.wav` for a near
 * miss saved beside it.
 */
export function clipOwner(name: string) {
	const match = /^(\d+)-(\d+)-(\d+)(-near)?\.wav$/.exec(name);
	if (!match) return null;
	return {
		guildId: match[1] as string,
		userId: match[2] as string,
		at: Number(match[3]),
		near: !!match[4],
	};
}

/**
 * The clips to delete: older than `keepDays`, or of someone whose clips are
 * no longer to be kept. `keepDays` of 0 or less keeps them however old. A name
 * that is not a clip's is left alone.
 */
export function clipsToDrop(
	names: Iterable<string>,
	{
		now = Date.now(),
		keepDays = WAKE_CLIP_KEEP_DAYS,
		drop = () => false,
	}: { now?: number; keepDays?: number; drop?: (userId: string, at: number) => boolean },
) {
	const dropped = new Set<string>();
	for (const name of names) {
		const owner = clipOwner(name);
		if (!owner) continue;
		const old = keepDays > 0 && now - owner.at > keepDays * DAY_MS;
		if (old || drop(owner.userId, owner.at)) dropped.add(name);
	}
	return dropped;
}

/**
 * `forgotten.txt`: when each person last asked for their clips to go, as
 * `<user id>\t<ms>` lines, the latest winning. A bare id, with no time, means
 * every clip of theirs.
 */
export function parseForgotten(text: string) {
	const forgotten = new Map<string, number>();
	for (const line of text.split("\n")) {
		const [id, at] = line.trim().split("\t");
		if (!id || !/^\d+$/.test(id)) continue;
		const ms = at === undefined ? Number.POSITIVE_INFINITY : Number(at);
		if (Number.isNaN(ms)) continue;
		forgotten.set(id, Math.max(forgotten.get(id) ?? 0, ms));
	}
	return forgotten;
}

/**
 * The lines of one of the clip notes (clips.tsv, outcomes.tsv,
 * near-misses.tsv) that name no deleted clip in any column.
 */
export function keptNotes(lines: string[], dropped: Set<string>) {
	return lines.filter(
		(line) => line.trim() && !line.split("\t").some((cell) => dropped.has(cell)),
	);
}

/** Uses older than the cut, or past the most kept, are dropped. */
export function trimUsage<T extends { at: number }>(
	events: T[],
	now = Date.now(),
	keepDays = USAGE_KEEP_DAYS,
	max = USAGE_MAX_EVENTS,
) {
	const since = now - keepDays * DAY_MS;
	const kept = events.filter((event) => event.at >= since);
	return kept.length > max ? kept.slice(kept.length - max) : kept;
}

/** How often each command was used, most used first. */
export function topCommands(events: { name: string }[], limit = 5) {
	const counts = new Map<string, number>();
	for (const { name } of events) counts.set(name, (counts.get(name) ?? 0) + 1);
	return [...counts]
		.map(([name, count]) => ({ name, count }))
		.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
		.slice(0, limit);
}

/**
 * Whether to keep each line of a log, fed the lines in order: the rule of
 * `trimLog`, one line at a time, for files too big to read whole.
 */
export function logLineKeeper(now: number, keepDays = LOG_KEEP_DAYS): (line: string) => boolean {
	const since = now - keepDays * DAY_MS;
	let keep = true;
	return (line) => {
		const stamp = /^T(\d{13}): /.exec(line);
		if (stamp) keep = Number(stamp[1]) >= since;
		return keep;
	};
}

/**
 * A log file's text without the lines older than `keepDays`. Each line starts
 * `T<ms>: `; a line without that stamp (a message that held a newline) goes
 * with the stamped line before it. Returns null when nothing is dropped.
 */
export function trimLog(text: string, now: number, keepDays = LOG_KEEP_DAYS): string | null {
	const keeps = logLineKeeper(now, keepDays);
	const lines = text.split("\n");
	const kept: string[] = [];
	let dropped = false;
	for (const [index, line] of lines.entries()) {
		// The empty string after the last newline
		if (index === lines.length - 1 && line === "") break;
		if (keeps(line)) kept.push(line);
		else dropped = true;
	}
	if (!dropped) return null;
	return kept.length ? `${kept.join("\n")}\n` : "";
}
