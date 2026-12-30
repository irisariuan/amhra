import { reviewAhead } from "../aiReview";
import { serverLocked, serverValue } from "../serverSetting";
import { CustomClient, type CustomAudioPlayer, type QueueItem } from "../custom";
import { languageText } from "../language";
import { logger } from "../log/logger";
import {
	connectionAt,
	destroyAudioPlayer,
	pauseAll,
	queueAt,
	serverQueues,
	timeFormat,
	unpauseAll,
} from "../voice/core";
import { LoadDropped } from "../voice/loading";
import { tellLoadFailed } from "../voice/stallWatch";
import { sentAway } from "../voice/seatLoss";
import { deleteSkipMessage, sendSkipMessage } from "../voice/segment";
import { getYouTubePlaylist, sameVideo } from "../youtube";
import { findUpcoming, requestSchedule } from "../voice/schedule";
import {
	addTrack,
	moveSong,
	queueOnTrack,
	removeSong,
	removeTrack,
	setTrackGap,
	setTrackLoop,
	setTrackVolume,
	skipTrack,
	trackById,
} from "../voice/mix";
import { mergeQueue } from "../voice/queueMerge";
import { SongEditType } from "./event";
import { SongEditRequest } from "./schema";
import { topUpRadio } from "../voice/suggest";
import { isMusicLink, readMusicLink, resolveMusicLink } from "../musicLinks";
import { firstMatch, queueRestOfLink, serverLinkRules } from "../voice/musicLinkQueue";
import { addAllowance, addLimitsApply, cappedVolume, noteAdded, tooLongHere } from "../moderation";
import { modLog } from "../modLog";
import { carryOwners } from "../moderationPlan";
import { keyOf } from "../voice/native";

const log = logger("player");

/** The dashboard is answered after this long, though the song still loads: its player shows how that goes. */
const LOAD_ANSWER_MS = 8_000;

/** Load a song and play it on a queue nothing plays on. */
async function startSong(player: CustomAudioPlayer, next: QueueItem, force?: boolean) {
	const { generation } = player;
	let answered = false;
	const start = async () => {
		try {
			const resource = await player.load(next, { force });
			if (resource) {
				return player.playResource(resource) ? "started" : "refused";
			}
			log.error(`Could not load ${next.url}`, { guild: player.guildId });
		} catch (error) {
			// Skipped, stopped, or put behind another song: nothing went wrong
			if (error instanceof LoadDropped) return player.generation === generation && !player.closed ? "started" : "stopped";
			log.error(`Could not load ${next.url}`, { guild: player.guildId, error });
		}
		if (answered) tellLoadFailed(player, next.url, next.title);
		return "failed";
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<"loading">((resolve) => {
		timer = setTimeout(() => {
			answered = true;
			resolve("loading");
		}, LOAD_ANSWER_MS);
	});
	return Promise.race([start(), late]).finally(() => clearTimeout(timer));
}

/**
 * Who is using the dashboard's player, as the server's moderation sees them
 * (lib/moderation.ts): their Discord id where it is known, whether they are
 * a DJ there, and whether they are blocked from the bot.
 */
export interface DashboardMember {
	discordId: string | null;
	dj: boolean;
	blocked: boolean;
	/** Whether a command is turned off for them there (lib/commandOffPlan.ts) */
	off: (command: string) => boolean;
	/** How they are shown in the moderation log (lib/modLog.ts accountAuthor) */
	author: { by?: string; account?: string };
}

/** Why a dashboard action was turned down, by the server's moderation or a web admin's lock; the dashboard says it in its own words. */
export type ModerationError = "blocked" | "dj-only" | "queue-limit" | "cooldown" | "unknown-member" | "locked" | "command-off" | "processing" | "song-changed" | "song-gone";
export type SongEditRefusal = { status: number; error: ModerationError };
const refused = (status: number, error: ModerationError): SongEditRefusal => ({ status, error });

/** What only a DJ may do from the dashboard where the server keeps it to DJs. */
const DJ_ACTIONS = new Set<SongEditType>([
	SongEditType.Stop,
	SongEditType.Skip,
	SongEditType.SetVolume,
	SongEditType.SetMainVolume,
	SongEditType.Quit,
	SongEditType.RemoveMixTrack,
	SongEditType.SkipMixTrack,
	SongEditType.SetMixTrack,
	SongEditType.MoveMixSong,
	// The whole queue at once: reordering and removing anyone's songs
	SongEditType.SetQueue,
	// The radio's songs are nobody's own
	SongEditType.RemoveRadioSong,
]);

/** Whether the server keeps things to DJs and this is not one. */
export const heldToDjs = (guildId: string, who: DashboardMember) => serverValue(guildId, "djOnly") === true && !who.dj;

/** Adds songs, and so is held to the queue limit and the wait between songs. */
const ADD_ACTIONS = new Set<SongEditType>([SongEditType.AddSong, SongEditType.AddPlaylist, SongEditType.AddMixSong]);

/** The command an action is on queue 1; on the others it is /mix's. */
const COMMAND_OF: Partial<Record<SongEditType, string>> = {
	[SongEditType.Pause]: "pause",
	[SongEditType.Resume]: "resume",
	[SongEditType.Skip]: "skip",
	[SongEditType.Stop]: "stop",
	[SongEditType.AddSong]: "play",
	[SongEditType.AddPlaylist]: "play",
	[SongEditType.SetTime]: "relocate",
	[SongEditType.RemoveSong]: "remove",
	[SongEditType.RemoveRadioSong]: "remove",
	[SongEditType.SetVolume]: "volume",
	[SongEditType.Mute]: "volume",
	[SongEditType.Unmute]: "volume",
	[SongEditType.Quit]: "disconnect",
	[SongEditType.Loop]: "loop",
	[SongEditType.SkipSegment]: "skipnonmusic",
	[SongEditType.AutoSuggest]: "radio",
	[SongEditType.AutoSkip]: "autoskipnonmusic",
	[SongEditType.SetSpeed]: "speed",
	[SongEditType.SetMainVolume]: "mix",
	[SongEditType.AddMixTrack]: "mix",
	[SongEditType.RemoveMixTrack]: "mix",
};

/**
 * The commands a dashboard action does the work of, so that one turned off in
 * Discord is off here too. None for what no command does: the crossfade, and
 * reordering queue 1.
 */
export function commandsFor(data: SongEditRequest): string[] {
	const plain = COMMAND_OF[data.action];
	if (plain) return [plain];
	const onMain = (track: string | null | undefined) => track === "1" || track === null;
	switch (data.action) {
		case SongEditType.AddMixSong:
			return [onMain(data.detail.track) ? "play" : "mix"];
		case SongEditType.RemoveMixSong:
			return [onMain(data.detail.track) ? "remove" : "mix"];
		case SongEditType.SkipMixTrack:
			return [onMain(data.detail.track) ? "skip" : "mix"];
		case SongEditType.MoveMixSong:
			return onMain(data.detail.from.track) && onMain(data.detail.to.track) ? [] : ["mix"];
		case SongEditType.SetMixTrack: {
			const { track, volume, gapMs, loop, paused } = data.detail;
			return [
				...(volume !== undefined || gapMs !== undefined ? ["mix"] : []),
				...(loop !== undefined ? [onMain(track) ? "loop" : "mix"] : []),
				// /mix does not pause: /pause and /resume do, on any queue
				...(paused !== undefined ? [paused ? "pause" : "resume"] : []),
			];
		}
		default:
			return [];
	}
}

/** Whether a queue sent back lacks a song that was in it. */
function leavesOut(before: readonly { url: string }[], sent: readonly { url: string }[]) {
	const left = sent.map((item) => item.url);
	return before.some(({ url }) => {
		const at = left.indexOf(url);
		if (at >= 0) left.splice(at, 1);
		return at < 0;
	});
}

/** Whether it is one of the many volumes a slider passes while it is held, and changes nothing else. */
export function isDragging(data: SongEditRequest) {
	if (data.action === SongEditType.SetVolume) return data.detail.dragging === true;
	if (data.action !== SongEditType.SetMixTrack) return false;
	const { volume, gapMs, loop, paused, dragging } = data.detail;
	return dragging === true && volume !== undefined && gapMs === undefined && loop === undefined && paused === undefined;
}

/** What each action did, for its line in the log. */
const DID: Record<SongEditType, string> = {
	[SongEditType.Pause]: "paused",
	[SongEditType.Resume]: "resumed",
	[SongEditType.Skip]: "skipped the song",
	[SongEditType.Stop]: "stopped the music",
	[SongEditType.AddSong]: "added a song",
	[SongEditType.AddPlaylist]: "added a playlist",
	[SongEditType.SetTime]: "moved within the song",
	[SongEditType.RemoveSong]: "removed a song",
	[SongEditType.RemoveRadioSong]: "removed a song the radio picked",
	[SongEditType.SetVolume]: "changed the volume",
	[SongEditType.SetCrossfade]: "changed the crossfade",
	[SongEditType.SetQueue]: "changed the queue",
	[SongEditType.Quit]: "sent the bot out of voice",
	[SongEditType.Mute]: "muted",
	[SongEditType.Unmute]: "unmuted",
	[SongEditType.Loop]: "changed the loop",
	[SongEditType.SkipSegment]: "skipped the non-music part",
	[SongEditType.AutoSuggest]: "changed the radio",
	[SongEditType.AutoSkip]: "changed auto skip",
	[SongEditType.SetMainVolume]: "changed queue 1's volume",
	[SongEditType.SetSpeed]: "changed the speed",
	[SongEditType.AddMixTrack]: "added a queue",
	[SongEditType.RemoveMixTrack]: "removed a queue",
	[SongEditType.SetMixTrack]: "changed a queue",
	[SongEditType.SkipMixTrack]: "skipped on a queue",
	[SongEditType.AddMixSong]: "added a song to a queue",
	[SongEditType.RemoveMixSong]: "removed a song from a queue",
	[SongEditType.MoveMixSong]: "moved a song",
};

/**
 * Carries out one action from the dashboard's player, and logs it as one line:
 * who did what, with what they sent in the line's detail. A volume that is
 * still being dragged is left out: where it is let go gets the line.
 */
export async function handleSongInterruption(
	client: CustomClient,
	data: SongEditRequest,
	who?: DashboardMember,
): Promise<number | SongEditRefusal> {
	const result = await editSong(client, data, who);
	const status = typeof result === "number" ? result : result.status;
	const name = who?.author.by ?? (who?.author.account ? `account ${who.author.account}` : "someone");
	// The whole queue is long, and says nothing the songs' own lines do not
	const sent = "detail" in data && data.action !== SongEditType.SetQueue ? JSON.stringify(data.detail) : undefined;
	if (status < 300) {
		if (isDragging(data)) return result;
		const song = "detail" in data && data.detail && "url" in data.detail && data.detail.url ? `: ${data.detail.url}` : "";
		log.info(`${name} ${DID[data.action]} from the dashboard${song}`, { guild: data.guildId, detail: sent });
	} else {
		const why = typeof result === "number" ? status : result.error;
		log.debug(`Dashboard ${data.action} by ${name} refused (${why})`, { guild: data.guildId, detail: sent });
	}
	return result;
}

async function editSong(
	client: CustomClient,
	data: SongEditRequest,
	who: DashboardMember = { discordId: null, dj: true, blocked: false, off: () => false, author: {} },
): Promise<number | SongEditRefusal> {
	const action = data.action;
	const guildId = data.guildId;
	const key = keyOf(data);
	const player = queueAt(client, key);
	if (!player) {
		log.debug("Dashboard action with no player", { guild: guildId });
		return 400;
	}
	// The server's moderation, as for the same commands in Discord
	if (who.blocked) return refused(403, "blocked");
	if (commandsFor(data).some(who.off)) return refused(403, "command-off");
	const djOnly = heldToDjs(guildId, who);
	if (djOnly && DJ_ACTIONS.has(action)) return refused(403, "dj-only");
	if (djOnly && action === SongEditType.RemoveSong) {
		const at = locate(player.queue, data.detail.index, data.detail.url);
		if (at < 0 && data.detail.url) return refused(409, "song-gone");
		const target = player.queue[at];
		if (!target || !who.discordId || target.by !== who.discordId) return refused(403, "dj-only");
	}
	if (djOnly && action === SongEditType.RemoveMixSong) {
		const track = laneById(player, data.detail.track);
		const target = track?.queue[locate(track.queue, data.detail.index, data.detail.url)];
		if (!target || !who.discordId || target.by !== who.discordId) return refused(403, "dj-only");
	}
	let room = Infinity;
	if (ADD_ACTIONS.has(action) && !who.dj) {
		if (who.discordId) {
			const allowance = addAllowance(guildId, who.discordId, who.dj, serverQueues(client, guildId), player.currentLanguage);
			if ("refusal" in allowance) return refused(429, allowance.why);
			room = allowance.room;
		} else if (addLimitsApply(guildId)) {
			// Nobody known to hold to the limits (a link from before links
			// noted whom they were for): adding is turned down while they apply
			return refused(403, "unknown-member");
		}
	}
	const by = who.discordId ?? undefined;
	// Made for a song that is not the one playing any more: someone else
	// skipped it, or it ended, between their seeing it and this
	if (
		(data.action === SongEditType.Skip || data.action === SongEditType.SetTime || data.action === SongEditType.SkipSegment) &&
		data.detail?.url &&
		(player.skipUnderway || !sameVideo(player.skipTarget?.url, data.detail.url))
	) {
		return refused(409, "song-changed");
	}
	switch (action) {
		case SongEditType.Pause: {
			pauseAll(player);
			break;
		}
		case SongEditType.Resume: {
			unpauseAll(player);
			break;
		}
		case SongEditType.SetTime: {
			if (!player.nowPlaying || !player.isPlaying) {
				log.debug("Dashboard seek with nothing playing", { guild: guildId });
				return 400;
			}
			if (
				data.detail.sec > player.nowPlaying.details.durationInSec ||
				data.detail.sec < 0
			) {
				log.debug(`Dashboard seek past the song: ${data.detail.sec} s`, { guild: guildId });
				return 400;
			}

			if (!player.canReach(data.detail.sec)) return refused(409, "processing");

			if (!player.seekTo(data.detail.sec)) return 409;
			await sendSkipMessage(player);
			break;
		}
		case SongEditType.AddSong: {
			// 202 tells the dashboard a premiere was scheduled rather than queued
			if (serverValue(guildId, "autoSchedulePremieres") !== false) {
				const upcoming = await findUpcoming(data.detail.url);
				if (upcoming) {
					// It would cut in on what plays then, as any scheduled song
					if (who.off("schedule")) return refused(403, "command-off");
					if (djOnly) return refused(403, "dj-only");
					const result = await requestSchedule({
						guildId,
						voiceKey: key,
						url: data.detail.url,
						at: null,
						channelId: player.channel?.id ?? null,
						createdBy: languageText(
							"schedule_from_dashboard",
							player.currentLanguage,
						),
						language: player.currentLanguage,
						upcoming,
					});
					if ("entry" in result) {
						return 202;
					}
				}
			}
			// The bot was sent away meanwhile
			if (player.closed) return 409;
			player.addToQueue(data.detail.url, false, undefined, true, by);
			if (by) noteAdded(guildId, by);
			if (!player.busy) {
				const next = player.shiftQueue();
				if (!next) return 400;
				const started = await startSong(player, { ...next, seek: next.seek ?? data.detail.seek }, data.detail.force);
				if (started === "failed") return 500;
			}
			break;
		}
		case SongEditType.AddPlaylist: {
			if (isMusicLink(data.detail.url)) {
				// Spotify or Apple Music: the first song is found on YouTube
				// now, the rest in order once it plays (lib/voice/musicLinkQueue.ts)
				const link = await resolveMusicLink(data.detail.url);
				const listing = link
					? await readMusicLink(link).catch((error) => {
							log.error(`Could not read ${link.url}`, { guild: guildId, error });
							return null;
						})
					: null;
				if (!listing) return 502;
				if (!listing.tracks.length) return 400;
				// The server's rules hold for the songs found, as for a
				// YouTube playlist: bans, the longest song, their share of the queue
				const rules = serverLinkRules(guildId, by, room);
				const { first, missed } = await firstMatch(listing.tracks, rules);
				if (!first) return 404;
				if (player.closed) return 409;
				player.addToQueue(first.video.url, false, data.detail.next ? 0 : undefined, true, by);
				if (by) noteAdded(guildId, by);
				if (!player.busy) {
					const next = player.shiftQueue();
					if (!next) return 400;
					const started = await startSong(player, next, data.detail.force);
					if (started === "failed") return 500;
					// Turned down (a ban, its length): the rest is not queued
					// behind a song that never started
					if (started === "refused") return 400;
					// The other songs were stopped along with it
					if (started === "stopped") break;
				}
				void queueRestOfLink({
					player,
					listing,
					first,
					next: !!data.detail.next,
					language: player.currentLanguage,
					rules,
					missedBefore: missed,
				}).catch((error) => log.error("Could not queue the rest of a music link", { guild: guildId, error }));
				break;
			}
			let playlist: Awaited<ReturnType<typeof getYouTubePlaylist>>;
			try {
				playlist = await getYouTubePlaylist(data.detail.url);
			} catch (error) {
				log.error(`Could not read playlist ${data.detail.url}`, { guild: guildId, error });
				return 502;
			}
			if (player.closed) return 409;
			if (!playlist.videos.length) {
				log.info(`Playlist ${data.detail.url} is empty`, { guild: guildId });
				return 400;
			}
			// Songs too long for the server are left out, then any past their share of the queue
			const fit = playlist.videos.filter((video) => !tooLongHere(guildId, video.durationInSec));
			if (!fit.length) return 400;
			player.bulkAddToQueue(
				(Number.isFinite(room) ? fit.slice(0, room) : fit).map((video) => video.url),
				false,
				data.detail.next ? 0 : undefined,
				undefined,
				by,
			);
			if (by) noteAdded(guildId, by);
			if (!player.busy) {
				const next = player.shiftQueue();
				if (!next) return 400;
				const started = await startSong(player, next, data.detail.force);
				if (started === "failed") return 500;
			}
			break;
		}
		case SongEditType.Stop: {
			modLog(guildId, "stopped", { ...(by ? { userId: by } : {}), ...who.author });
			player.cleanStop();
			break;
		}
		case SongEditType.Skip: {
			// An older dashboard, which does not say which song: skipped already
			if (player.skipUnderway) break;
			const skipping = player.loading ?? player.nowPlaying;
			modLog(guildId, "skipped", {
				...(by ? { userId: by } : {}),
				...who.author,
				title: skipping?.title ?? undefined,
				url: skipping?.url,
			});
			player.stop();
			break;
		}
		case SongEditType.RemoveSong: {
			// Found by its link where the queue has moved since they saw it
			const at = locate(player.queue, data.detail.index, data.detail.url);
			if (at < 0 && data.detail.url) return refused(409, "song-gone");
			const removedSong = at < 0 ? undefined : player.queue.splice(at, 1)[0];
			if (removedSong) {
				player.prefetchRadio();
				reviewAhead(player);
			} else {
				log.debug("Dashboard asked to remove a song that is gone", { guild: guildId });
				return 400;
			}
			break;
		}
		case SongEditType.RemoveRadioSong: {
			if (!player.removeRadioPick(data.detail.url)) return 404;
			// Another takes its place
			void topUpRadio(player).then(() => player.settleWait());
			break;
		}
		case SongEditType.SetVolume: {
			player.setVolume(cappedVolume(guildId, data.detail.volume * 100) / 100, data.detail.dragging);
			break;
		}
		case SongEditType.SetCrossfade: {
			if (
				(data.detail.crossfadeMs !== undefined && serverLocked(guildId, "crossfadeMs")) ||
				(data.detail.skipFadeMs !== undefined && serverLocked(guildId, "skipFadeMs"))
			) {
				return refused(403, "locked");
			}
			player.setFades(data.detail);
			break;
		}
		case SongEditType.SetQueue: {
			if (data.detail.queue) {
				// Reordering is no command; leaving songs out is /remove
				const { queue, before } = data.detail;
				const seen = before?.map((url) => ({ url })) ?? player.queue;
				if (who.off("remove") && leavesOut(seen, queue)) return refused(403, "command-off");
				// Who added each song is the bot's to know, not the dashboard's to
				// send; someone held to the limits cannot add songs by naming them here
				const keepNew = !who.off("play") && (who.dj || !addLimitsApply(guildId));
				// With the queue they saw, only what they changed is changed, and
				// what others did meanwhile stays. Older dashboards do not send it.
				player.queue = before
					? mergeQueue<QueueItem>(before, queue, player.queue, keepNew)
					: carryOwners(player.queue, queue, keepNew);
				reviewAhead(player);
			} else {
				return 400;
			}
			break;
		}
		case SongEditType.Quit: {
			player.stop();
			// A helper's player goes with its connection
			const connection = connectionAt(key);
			connection?.destroy();
			if (connection) sentAway(connection);
			if (!player.helper) destroyAudioPlayer(client, guildId);
			break;
		}
		case SongEditType.Unmute: {
			player.unmute();
			break;
		}
		case SongEditType.Mute: {
			player.mute();
			break;
		}
		case SongEditType.Loop: {
			// A web admin's lock holds the server's starting choice in place.
			if (serverLocked(guildId, "loop")) return refused(403, "locked");
			if (data.detail.loop) {
				player.enableLoop();
			} else {
				player.disableLoop();
			}
			break;
		}
		case SongEditType.AutoSuggest: {
			if (serverLocked(guildId, "radio")) return refused(403, "locked");
			player.customSetting.autoSuggest = data.detail.autoSuggest;
			if (!data.detail.autoSuggest) player.settleWait();
			if (player.isPlaying) void topUpRadio(player);
			break;
		}
		case SongEditType.AutoSkip: {
			if (serverLocked(guildId, "autoSkip")) return refused(403, "locked");
			player.customSetting.autoSkipSegment = data.detail.autoSkip;
			break;
		}
		case SongEditType.SkipSegment: {
			const result = await player.skipCurrentSegment({ asked: true });
			if (result.processing) return refused(409, "processing");
			if (result.success) {
				if (player.activeSkipMessage && result.skipTo) {
					await player.activeSkipMessage.edit({
						content: languageText(
							result.skipped
								? "segment_skip_next"
								: "segment_skip",
							player.currentLanguage,
							{ pos: timeFormat(result.skipTo.segment[1]) },
						),
						components: [],
					});
					player.activeSkipMessage = null;
				}
			} else {
				log.warn("Could not skip the non-music part", { guild: guildId });
				return 500;
			}
			break;
		}
		case SongEditType.AddMixTrack: {
			const track = addTrack(player, player.channel, {
				...data.detail,
				// Held under the server's cap, as every other volume is
				volume: data.detail.volume === undefined ? undefined : cappedVolume(guildId, percent(data.detail.volume)),
			});
			if (!track) return 422;
			break;
		}
		case SongEditType.RemoveMixTrack: {
			const track = laneById(player, data.detail.track);
			if (!track) return 404;
			// Queue 1 is the guild's own, and stays
			if (track === player) return 409;
			removeTrack(track);
			break;
		}
		case SongEditType.SetMixTrack: {
			const track = laneById(player, data.detail.track);
			if (!track) return 404;
			const { volume, gapMs, loop, paused, dragging } = data.detail;
			if (volume !== undefined) {
				// Queue 1's own level; its `volume` is the bot's
				if (track === player) player.setMainVolume(cappedVolume(guildId, percent(volume)), dragging);
				else setTrackVolume(track, cappedVolume(guildId, percent(volume)), dragging);
			}
			if (gapMs !== undefined) setTrackGap(track, gapMs);
			if (paused === true) track.pause();
			if (paused === false) track.unpause();
			// Last, so the other fields still apply: a locked loop says so
			if (loop !== undefined && !setTrackLoop(track, loop)) return 403;
			break;
		}
		case SongEditType.SkipMixTrack: {
			const track = laneById(player, data.detail.track);
			if (!track) return 404;
			const { url } = data.detail;
			if (url && (track.skipUnderway || !sameVideo((track.skipTarget ?? track.upNext)?.url, url))) return refused(409, "song-changed");
			skipTrack(track);
			break;
		}
		case SongEditType.AddMixSong: {
			if (!connectionAt(key)) return 409;
			const { url, index, volume, gapMs, loop } = data.detail;
			let track: CustomAudioPlayer | undefined;
			if (data.detail.track !== undefined) {
				track = laneById(player, data.detail.track);
				if (!track) return 404;
			}
			const result = await queueOnTrack(player, url, {
				track,
				index,
				// Only used for a new queue; held under the server's cap
				volume: volume === undefined ? undefined : cappedVolume(guildId, percent(volume)),
				gapMs,
				loop,
				channel: player.channel,
				by,
			});
			if ("error" in result) {
				log.warn(`Could not queue ${url}: ${result.error.replaceAll("_", " ")}`, { guild: guildId });
				return { not_found: 404, full: 422, queue_full: 422, left: 409 }[result.error];
			}
			if (by) noteAdded(guildId, by);
			break;
		}
		case SongEditType.RemoveMixSong: {
			const track = laneById(player, data.detail.track);
			if (!track) return 404;
			const at = locate(track.queue, data.detail.index, data.detail.url);
			if (at < 0) return 404;
			removeSong(track, at);
			break;
		}
		case SongEditType.MoveMixSong: {
			const status = await moveMixSong(player, data.detail);
			if (status !== 200) return status;
			break;
		}
		case SongEditType.SetSpeed: {
			const track = data.detail.track === undefined ? player : laneById(player, data.detail.track);
			if (!track) return 404;
			track.setSpeed(data.detail.speed);
			break;
		}
		case SongEditType.SetMainVolume: {
			const volume = cappedVolume(guildId, percent(data.detail.volume));
			player.setMainVolume(volume);
			break;
		}
		default:
			return 400;
	}
	return 200;
}

/** A linear volume from the dashboard as the whole percent `/mix` shows. */
function percent(volume: number) {
	return Math.round(volume * 100);
}

/**
 * Where a song the caller saw at `index` is now: there if it still is, found
 * by URL if the list moved, and -1 if it is gone.
 */
function locate(list: readonly { url: string }[], index: number, url?: string) {
	if (!url || list[index]?.url === url) return list[index] ? index : -1;
	return list.findIndex((item) => item.url === url);
}

type MoveDetail = Extract<SongEditRequest, { action: SongEditType.MoveMixSong }>["detail"];

/**
 * Move a queued song between the guild's queue and the mix's tracks, or along
 * either. Taken from where it was only once it has a place to go, so a move
 * that fails leaves everything as it was.
 */
async function moveMixSong(
	player: CustomAudioPlayer,
	{ from, to, url }: MoveDetail,
): Promise<number> {
	// `null` is queue 1, as older dashboards name it
	const source = laneById(player, from.track ?? "1");
	if (!source) return 404;
	const at = locate(source.queue, from.index, url);
	const song = source.queue[at];
	if (!song) return 404;

	let target = to.track === "new" ? undefined : laneById(player, to.track ?? "1");
	if (to.track === "new") {
		// Made in the source's image, so dragging a song out to a lane of its
		// own does not also reset its volume
		target =
			addTrack(player, player.channel, {
				volume: source === player ? player.mainVolume : Math.round(source.volume * 100),
				gapMs: source.gapMs,
			}) ?? undefined;
		if (!target) return 422;
	}
	if (!target) return 404;
	// Queues past the first play in the sidecar's voice session
	if (target !== player && !connectionAt(player.voiceKey)) return 409;
	if (!moveSong(source, at, target, to.index ?? target.queue.length, to.gapMs)) return 422;
	return 200;
}

/** A queue by the id the dashboard gives it: "1" is the player itself. */
function laneById(player: CustomAudioPlayer, id: string) {
	return id === "1" ? player : trackById(player.voiceKey, id);
}
