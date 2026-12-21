import { PermissionFlagsBits, type Guild, type GuildMember, type User } from "discord.js";
import type { CustomAudioPlayer } from "./custom";
import type { Language } from "./interaction";
import { languageText } from "./language";
import { memberBlockFor } from "./memberBlock";
import { modLog } from "./modLog";
import { capVolume, channelAllowed, cooldownLeft, liveChannels, queueRoom, tooLong } from "./moderationPlan";
import { guildSetting } from "./guildSetting";
import { serverValue } from "./serverSetting";
import { flagsFor, isDj, type ServerActor } from "./serverSettingPlan";
import { cachedVideoDetails } from "./youtube";

/**
 * Applies a server's moderation settings (lib/moderationPlan.ts has the
 * rules) where members use the bot: slash commands, @mentions and voice
 * commands, which all end in the same command code, and playback.
 */

/**
 * Who a member is to their server's settings, as lib/serverAccess.ts's
 * memberActor works it out: keep the two the same. Not imported from there:
 * that file reaches the database, and playback, which comes through here,
 * must not.
 */
function memberActor(member: GuildMember): ServerActor {
	return {
		webAdmin: false,
		admin: member.permissions.has(PermissionFlagsBits.Administrator),
		flags: flagsFor(member.roles.cache.keys(), guildSetting(member.guild.id).roles),
	};
}

/** The member behind a command, from the server's cache; null when it is not to hand. */
export function guildMemberOf(guild: Guild | null | undefined, user: User | { id: string }): GuildMember | null {
	return guild?.members.cache.get(user.id) ?? null;
}

/** Whether a member counts as a DJ in their server. Someone unknown does not. */
export function memberIsDj(member: GuildMember | null | undefined): boolean {
	return !!member && isDj(memberActor(member));
}

/** Commands someone blocked, or outside the music channels, may still use: their own data, and what version runs. */
const ALWAYS_ALLOWED = new Set(["privacy", "version"]);

/**
 * Why a member may not use a command here, as shown to them; null when they
 * may. `channel` is the text channel it was used in; null for voice, which
 * has no text channel to be kept out of.
 */
export function commandRefusal(
	guildId: string | null,
	userId: string,
	command: string,
	language: Language,
	channel: { id: string; parentId?: string | null } | null,
	member: GuildMember | null,
	guild: Guild | null = member?.guild ?? null,
): string | null {
	if (ALWAYS_ALLOWED.has(command.toLowerCase())) return null;
	const blocked = memberBlockFor(guildId, userId);
	if (blocked) {
		const { block, scope } = blocked;
		const until =
			block.until === null
				? languageText("song_ban_forever", language)
				: languageText("song_ban_until", language, { time: `<t:${Math.floor(block.until / 1000)}:R>` });
		return languageText(scope === "global" ? "member_blocked_global" : "member_blocked", language, { until });
	}
	if (!guildId || !channel) return null;
	// Channels since deleted are left out: with none left, commands work everywhere
	const channels = liveChannels(serverValue(guildId, "musicChannels"), guild ? (id) => guild.channels.cache.has(id) : null);
	if (channelAllowed(channels, channel.id, channel.parentId)) return null;
	// Administrators are not kept to the music channels
	if (member && memberActor(member).admin) return null;
	return languageText("music_channel_only", language, {
		channels: (channels ?? []).map((id) => `<#${id}>`).join(" "),
	});
}

/** Note that a block kept someone out, at most once a minute per person, so spam does not flood the log. */
const lastRefusalLog = new Map<string, number>();
export function logBlockRefused(guildId: string | null, userId: string, command: string) {
	if (!guildId) return;
	const key = `${guildId}:${userId}`;
	const now = Date.now();
	if ((lastRefusalLog.get(key) ?? 0) > now - 60_000) return;
	lastRefusalLog.set(key, now);
	modLog(guildId, "block_refused", { userId, detail: `/${command}` });
}

// ---- Adding songs ----

/** When each person last added a song, per server: `${guildId}:${userId}`. */
const lastAdded = new Map<string, number>();

/**
 * Note that someone is adding a song, for the wait between songs. Noted as
 * soon as they may, before the search, so requests sent together do not all
 * get through. Returns what takes the mark back when nothing was added.
 */
export function noteAdded(guildId: string, userId: string, now = Date.now()): () => void {
	const key = `${guildId}:${userId}`;
	const before = lastAdded.get(key);
	lastAdded.set(key, now);
	// Old marks are dropped now and then, so the map does not only grow
	if (lastAdded.size > 5000) {
		for (const [old, at] of lastAdded) if (now - at > 60 * 60 * 1000) lastAdded.delete(old);
	}
	return () => {
		// Only this mark: a later add's stays
		if (lastAdded.get(key) !== now) return;
		if (before === undefined) lastAdded.delete(key);
		else lastAdded.set(key, before);
	};
}

/** When someone last added a song in a server, as the wait counts from. */
export function lastAddedAt(guildId: string, userId: string): number | undefined {
	return lastAdded.get(`${guildId}:${userId}`);
}

/** How many of someone's songs wait in a server's queues; loop copies do not count. */
export function waitingFor(queues: readonly CustomAudioPlayer[], userId: string): number {
	let count = 0;
	for (const player of queues) for (const item of player.queue) if (item.by === userId && !item.repeating) count++;
	return count;
}

/**
 * Whether someone may add songs now, and how many. A DJ always may, and as
 * many as they like. Otherwise `refusal` says why not, or `room` how many.
 */
export function addAllowance(
	guildId: string,
	userId: string,
	dj: boolean,
	queues: readonly CustomAudioPlayer[],
	language: Language,
	now = Date.now(),
): { refusal: string; why: "cooldown" | "queue-limit" } | { room: number } {
	if (dj) return { room: Infinity };
	const wait = cooldownLeft(lastAdded.get(`${guildId}:${userId}`), serverValue(guildId, "playCooldownSec"), now);
	// Not logged: the wait is there against spam, and would fill the log with it
	if (wait > 0) {
		return {
			refusal: languageText("play_cooldown", language, { time: `<t:${Math.ceil((now + wait) / 1000)}:R>` }),
			why: "cooldown",
		};
	}
	const limit = serverValue(guildId, "queueLimit");
	const room = queueRoom(waitingFor(queues, userId), limit);
	if (room <= 0) {
		modLog(guildId, "queue_limited", { userId, detail: `${limit}` });
		return { refusal: languageText("queue_limit_reached", language, { max: limit ?? 0 }), why: "queue-limit" };
	}
	return { room };
}

/** Whether the server holds members to a queue limit or a wait between songs. */
export function addLimitsApply(guildId: string) {
	return (serverValue(guildId, "queueLimit") ?? 0) > 0 || (serverValue(guildId, "playCooldownSec") ?? 0) > 0;
}

/** Whether a song of this many seconds is too long for the server. */
export function tooLongHere(guildId: string, seconds: number | null | undefined) {
	return tooLong(seconds, serverValue(guildId, "maxSongMinutes"));
}

/** A volume, in percent, held under the server's cap. */
export function cappedVolume(guildId: string, percent: number) {
	return capVolume(percent, serverValue(guildId, "maxVolume"));
}

/** Whether DJ-only rules apply in a server and the member is not a DJ there. */
export function djRefused(guildId: string, member: GuildMember | null | undefined) {
	return serverValue(guildId, "djOnly") === true && !memberIsDj(member);
}

/**
 * Whether a queued link may be handed to the sidecar ahead of time, as far as
 * the length limit and the age-restricted filter go. Only what is known now
 * counts; an unknown length or rating arms, and playResource checks again.
 */
export function mayArmModerated(guildId: string, url: string): boolean {
	const details = cachedVideoDetails(url);
	if (!details) return true;
	if (tooLongHere(guildId, details.durationInSec)) return false;
	return !(details.ageRestricted === true && serverValue(guildId, "blockAgeRestricted") === true);
}
