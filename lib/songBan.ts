import { randomUUID } from "node:crypto";
import type { CustomAudioPlayer } from "./custom";
import { GLOBAL_SERVER_ID } from "./guildSetting";
import { Language } from "./interaction";
import { languageText, parseLocale } from "./language";
import { logger } from "./log/logger";
import { serverValue } from "./serverSetting";
import { settingStore } from "./settingStore";
import {
	checkBanRequest,
	findBan,
	isActive,
	withBan,
	type CheckedBan,
	type FoundBan,
	type SongBan,
	type SongFacts,
} from "./songBanPlan";
import { cachedVideoTitle, getYouTubeVideoId } from "./youtube";

const log = logger("player");

/**
 * Song bans, kept per server and for every server (lib/songBanPlan.ts has the
 * rules). A file, like the server settings, so playback never waits on the
 * database. Keyed like data/guildSetting.json: a guild id, or "*" for all.
 */
const store = settingStore<{ bans: SongBan[] }>(`${process.cwd()}/data/songBans.json`);

/** Point the store at another file, for tests. */
export const useSongBanFile = store.use;

/** A level's bans still in force. `level` is a guild id or "*". */
export function levelBans(level: string, now = Date.now()): SongBan[] {
	return (store.get(level).bans ?? []).filter((ban) => isActive(ban, now));
}

/** Add a ban to a level. Null when the level already holds the most it may. */
export function addBan(
	level: string,
	checked: CheckedBan,
	extra: { by: string; title?: string | null },
	now = Date.now(),
): SongBan | null {
	const ban: SongBan = {
		id: randomUUID(),
		kind: checked.kind,
		value: checked.kind === "video" ? checked.videoId : checked.pattern,
		...(checked.kind === "video" && extra.title ? { title: extra.title } : {}),
		until: checked.until,
		...(checked.reason ? { reason: checked.reason } : {}),
		by: extra.by,
		createdAt: now,
	};
	const next = withBan(store.get(level).bans ?? [], ban, now);
	if (!next) return null;
	store.replace(level, { bans: next });
	return ban;
}

/**
 * Change a ban in place: its pattern or video, its end, its reason. The
 * change is checked as a new ban would be. Null when there is no such ban;
 * an error when the change is refused.
 */
export function editBan(
	level: string,
	id: string,
	change: { value?: unknown; until?: unknown; reason?: unknown },
	videoIdOf: (text: string) => string | null,
	extra: { by: string; title?: string | null },
	now = Date.now(),
): SongBan | { error: string } | null {
	const bans = levelBans(level, now);
	const old = bans.find((ban) => ban.id === id);
	if (!old) return null;
	const checked = checkBanRequest(
		{
			kind: old.kind,
			value: change.value ?? old.value,
			until: "until" in change ? change.until : old.until,
			reason: "reason" in change ? change.reason : old.reason,
		},
		videoIdOf,
		now,
	);
	if ("error" in checked) return checked;
	const value = checked.kind === "video" ? checked.videoId : checked.pattern;
	const title = checked.kind === "video" ? (value === old.value ? old.title : extra.title) : undefined;
	const ban: SongBan = {
		id: old.id,
		kind: old.kind,
		value,
		...(title ? { title } : {}),
		until: checked.until,
		...(checked.reason ? { reason: checked.reason } : {}),
		by: old.by,
		createdAt: old.createdAt,
		editedBy: extra.by,
		editedAt: now,
	};
	// Edited into the same song as another ban: that one gives way
	const next = withBan(bans.filter((other) => other.id !== id), ban, now);
	if (!next) return { error: "full" };
	store.replace(level, { bans: next });
	return ban;
}

/** Lift a ban. False when the level has no ban with that id. */
export function removeBan(level: string, id: string, now = Date.now()): boolean {
	const bans = store.get(level).bans ?? [];
	if (!bans.some((ban) => ban.id === id)) return false;
	const kept = bans.filter((ban) => ban.id !== id && isActive(ban, now));
	store.replace(level, kept.length ? { bans: kept } : {});
	return true;
}

/** The ban that stops a song in a guild, from the guild's own bans or everyone's. */
export function songBanFor(guildId: string | null, song: SongFacts, now = Date.now()): FoundBan | null {
	return findBan(
		{
			server: guildId ? levelBans(guildId, now) : [],
			global: levelBans(GLOBAL_SERVER_ID, now),
		},
		song,
		now,
	);
}

/** What is known about a track from its link and, if it has one, its title. */
export function songFacts(url: string, title?: string | null, videoId?: string | null): SongFacts {
	return {
		videoId: videoId ?? getYouTubeVideoId(url),
		title: title ?? cachedVideoTitle(url),
	};
}

/**
 * Whether a queued link may be handed to the sidecar ahead of time. Only what
 * is known right now counts: the id, and the title if it was looked up lately.
 * A track not armed still plays, after the check in playResource.
 */
export function mayArm(guildId: string, url: string): boolean {
	return !songBanFor(guildId, songFacts(url));
}

/** The words for "banned until …", in a language, for Discord. */
export function banUntilText(found: FoundBan, language: Language): string {
	return found.ban.until === null
		? languageText("song_ban_forever", language)
		: languageText("song_ban_until", language, { time: `<t:${Math.floor(found.ban.until / 1000)}:R>` });
}

/** The language notices in a player's channel are in. */
export function playerLanguage(player: CustomAudioPlayer): Language {
	const channel = player.channel;
	const guild = channel && "guild" in channel ? channel.guild : null;
	const chosen = serverValue(player.guildId, "language") as Language | undefined;
	const language = chosen ?? (guild ? parseLocale(guild.preferredLocale) : Language.English);
	return language === Language.Unsupported ? Language.English : language;
}

/** Post a notice in the player's channel, mentioning nobody. */
export function notify(player: CustomAudioPlayer, content: string) {
	const channel = player.channel;
	if (!channel?.isSendable()) return;
	channel
		.send({ content, flags: ["SuppressEmbeds"], allowedMentions: { parse: [] } })
		.catch((error) => log.warn("Could not post a notice", { guild: player.guildId, error }));
}

/** The notice that a song was passed over for a ban; posted unless `send` is false. */
export function announceBanned(player: CustomAudioPlayer, title: string, found: FoundBan, send = true) {
	const language = playerLanguage(player);
	const content = languageText(
		found.scope === "global" ? "song_ban_skipped_global" : "song_ban_skipped",
		language,
		{ title, until: banUntilText(found, language) },
	);
	if (send) notify(player, content);
	return content;
}

/**
 * After a ban is added: stop it where it is playing now. Queued copies are
 * passed over as they come up, by the check in playResource.
 */
export function skipNowBanned(players: Iterable<CustomAudioPlayer>, level: string) {
	for (const player of players) {
		if (level !== GLOBAL_SERVER_ID && player.guildId !== level) continue;
		const playing = player.nowPlaying;
		if (!playing || !player.isPlaying) continue;
		const found = songBanFor(player.guildId, songFacts(playing.url, playing.title, playing.videoId));
		if (!found) continue;
		announceBanned(player, playing.title, found);
		player.stop();
	}
}
