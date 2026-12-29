import { autoUpgradeEnabled, guildActivity, supervised } from "../autoUpgrade";
import type { CustomClient } from "../custom";
import { handPulled, readDeployState } from "../deploy";
import { hotUpgradeReady } from "../hotUpgrade";
import { troubleSince } from "../log/logger";
import { type ServerStatus, summariseStatus } from "./statusSummary";
import { currentWindow, hasUpdate, repeatingWindow } from "../maintenance";
import { readSetting } from "../setting";
import { deployBuilds, runningSha } from "../version";
import { holdFor } from "../upgradePlan";
import { getFolderSize } from "../voice/cache";
import { voiceProblem } from "../voice/native";
import { extraQueues } from "../voice/queues";
import { runningSidecar } from "../voice/sidecar";

/**
 * Everything the admin dashboard's overview shows, in one read.
 *
 * The parts come from all over the bot (deploy state, the maintenance plan,
 * the players, the sidecar pool), so this gathers them in one place and hands
 * the dashboard plain data. The counting is in statusSummary.ts, so it can
 * be tested without Discord.
 */

/** When the process started, not this module: it can be replaced while the bot runs. */
const startedAt = performance.timeOrigin;

/** Reads what each server the bot is in is doing. */
export function serverStatuses(client: CustomClient): ServerStatus[] {
	const pool = runningSidecar();
	const old = pool?.guildsOnOldBuild() ?? new Set<string>();
	const activity = new Map(guildActivity(client).map((a) => [a.guildId, a]));
	return [...client.guilds.cache.values()].map((guild) => {
		const player = client.player.get(guild.id);
		const extras = extraQueues(guild.id);
		const queues = [...(player ? [player] : []), ...extras];
		const voice = guild.members.me?.voice.channel ?? null;
		const a = activity.get(guild.id);
		return {
			id: guild.id,
			name: guild.name,
			iconUrl: guild.iconURL({ size: 64 }),
			members: guild.memberCount ?? null,
			voiceChannel: voice?.name ?? null,
			listeners: a?.listeners ?? null,
			playing: queues.some((q) => q.isPlaying),
			paused: queues.length > 0 && queues.every((q) => !q.isPlaying || q.isPaused),
			nowPlaying: player?.isPlaying ? (player.nowPlaying?.details.title ?? null) : null,
			nowPlayingUrl: player?.isPlaying ? (player.nowPlaying?.url ?? null) : null,
			queued: queues.reduce((n, q) => n + q.queue.length, 0),
			queues: queues.length,
			scheduled: a?.scheduled ?? false,
			hold: a ? holdFor(a) : null,
			onOldVoiceBuild: old.has(guild.id),
		};
	});
}

let cacheSize: { bytes: number; at: number } | null = null;
const CACHE_SIZE_TTL_MS = 60_000;

/** The cache was changed by hand: the next status counts it again. */
export function forgetCacheSize() {
	cacheSize = null;
}

/** Listing the cache folder is slow on a big cache, so it is read once a minute at most. */
async function cachedFolderSize(now: number): Promise<number | null> {
	if (cacheSize && now - cacheSize.at < CACHE_SIZE_TTL_MS) return cacheSize.bytes;
	try {
		cacheSize = { bytes: await getFolderSize(), at: now };
		return cacheSize.bytes;
	} catch {
		return null;
	}
}

/** The whole overview, as GET /api/admin/status serves it. */
export async function collectStatus(client: CustomClient) {
	const now = Date.now();
	const deploy = readDeployState();
	const servers = serverStatuses(client);
	const update = hasUpdate();
	let window = currentWindow(now, undefined, update);
	// The sweep skips a repeating window with nothing to put in once it starts.
	if (window && window.onlyWithUpdate && !update && window.start <= now) {
		window = currentWindow(now, new Set([window.start]), update);
	}
	const summary = summariseStatus({
		now,
		servers,
		deploy,
		supervised: supervised(),
		autoUpgrade: autoUpgradeEnabled(),
		hasUpdate: update,
		withoutRestart: hotUpgradeReady(),
		nextWindow: window,
		repeating: repeatingWindow(),
		trouble: troubleSince(now),
	});
	const setting = readSetting();
	const pool = runningSidecar();
	const memory = process.memoryUsage();
	return {
		generatedAt: new Date(now).toISOString(),
		bot: {
			tag: client.user?.tag ?? null,
			avatarUrl: client.user?.displayAvatarURL({ size: 64 }) ?? null,
			startedAt: new Date(startedAt).toISOString(),
			uptimeMs: now - startedAt,
			version: {
				sha: runningSha(deploy),
				appliedAt: deploy?.applied?.appliedAt ?? null,
				previous: deploy?.previous?.sha ?? null,
				nativeSha: deploy?.native?.sha ?? null,
				/** Set when the source was pulled by hand past `sha`, whose built code still runs. */
				handPulled: handPulled(deploy),
			},
			/** The release (`build-N`) of each commit named here, so a version always shows both. */
			builds: deployBuilds(deploy),
			runtime: typeof Bun !== "undefined" ? `Bun ${Bun.version}` : `Node ${process.version}`,
			platform: `${process.platform}-${process.arch}`,
			memory: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed },
			discordPingMs: client.ws.ping >= 0 ? client.ws.ping : null,
			supervised: supervised(),
			autoUpgrade: autoUpgradeEnabled(),
		},
		voice: {
			/** Whether the bot can play at all; false when something below is wrong. */
			rust: voiceProblem() === null,
			/** The Rust programs are "missing", or the sidecar is "failing" to start. */
			problem: voiceProblem(),
			sidecarRunning: pool?.running ?? false,
			voiceSessions: pool?.guilds.size ?? 0,
		},
		cache: {
			bytes: await cachedFolderSize(now),
			maxBytes: setting.MAX_CACHE_IN_GB ? setting.MAX_CACHE_IN_GB * 1024 ** 3 : null,
		},
		servers,
		...summary,
	};
}

export type BotStatus = Awaited<ReturnType<typeof collectStatus>>;
