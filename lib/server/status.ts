import { execFileSync } from "node:child_process";
import { autoUpgradeEnabled, guildActivity, supervised } from "../autoUpgrade";
import type { CustomClient } from "../custom";
import { readDeployState } from "../deploy";
import type { Log } from "../log/load";
import { type ServerStatus, summariseStatus } from "./statusSummary";
import { currentWindow, hasUpdate, repeatingWindow } from "../maintenance";
import { readSetting } from "../setting";
import { holdFor } from "../upgradePlan";
import { getFolderSize } from "../voice/cache";
import { nativeVoiceActive } from "../voice/native";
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

const startedAt = Date.now();

let gitSha: string | null | undefined;
/** The checkout's commit, for a bot not run under the supervisor. Read once. */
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
export async function collectStatus(client: CustomClient, recentLogs: readonly Log[]) {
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
		nextWindow: window,
		repeating: repeatingWindow(),
		recentLogs,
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
				sha: deploy?.applied?.sha ?? checkoutSha(),
				appliedAt: deploy?.applied?.appliedAt ?? null,
				previous: deploy?.previous?.sha ?? null,
				nativeSha: deploy?.native?.sha ?? null,
			},
			runtime: typeof Bun !== "undefined" ? `Bun ${Bun.version}` : `Node ${process.version}`,
			platform: `${process.platform}-${process.arch}`,
			memory: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed },
			discordPingMs: client.ws.ping >= 0 ? client.ws.ping : null,
			supervised: supervised(),
			autoUpgrade: autoUpgradeEnabled(),
		},
		voice: {
			rust: nativeVoiceActive(),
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
