import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ModuleReader, type Sources } from "./moduleFacts";

/**
 * Whether a release can go into the running bot by replacing only the modules
 * it changed, or needs the bot to start again (docs/DEPLOY.md, "Without a
 * restart").
 *
 * The compiled code of the two builds is compared, not the commits, so a
 * change to comments or types alone changes nothing. Then each changed module
 * has to be one that can be run again (moduleFacts.ts). A module that kept a
 * value from a changed one when it loaded is run again too, and so on up; when
 * that reaches one that cannot be, the release waits for a restart.
 */

/**
 * State that may start over: caches filled again on the next use, and nothing
 * else. Anything not listed here keeps its module from being replaced, so a
 * new variable is safe until someone has looked at it.
 */
export const MAY_START_OVER: Record<string, string[]> = {
	"lib/auth/discord.js": ["userGuildCache"],
	"lib/botProfile.js": ["banners", "helperBanners", "descriptions", "helperBanner", "forgetHelperBanner", "botDescription", "forgetBotDescription"],
	// Read again from data/lang.
	"lib/language.js": ["languages"],
	// A search still running ends on its own.
	"lib/log/search.js": ["lastRead"],
	// TIME_TAG is a pattern whose place is set before each use.
	"lib/lyrics.js": ["cache", "pending", "TIME_TAG"],
	// When someone was last refused, to log it once a minute, and last added a song.
	"lib/moderation.js": ["lastRefusalLog", "lastAdded"],
	"lib/musicLinks.js": ["listings", "matches", "spotifyToken"],
	"lib/pipeline.js": ["cache", "failures", "pending"],
	"lib/server/core.js": ["cachedSettingSchema"],
	"lib/server/playerAccess.js": ["freshMembers"],
	"lib/server/status.js": ["cacheSize"],
	// Made empty, and never filled.
	"lib/serverSettingPlan.js": ["NO_FLAGS"],
	// Every change is on the disk before the call that makes it returns.
	"lib/tickets.js": ["file", "loaded"],
	"lib/voice/segment.js": ["cache"],
	"lib/youtube.js": ["client", "searches", "videoInfos"],
	"lib/youtubePlaylist.js": ["visitorMint", "listings"],
};

/** Compiled code the running bot loads. The rest of dist is for tools and the supervisor. */
export function botModule(path: string): boolean {
	return path === "index.js" || /^(lib|commands)\/.+\.js$/.test(path);
}

export type HotPlan =
	| {
			hot: true;
			/** Modules to run again, in order: those the later ones read while loading come first. */
			replace: string[];
			/** Modules the running bot does not have yet. */
			add: string[];
	  }
	| { hot: false; reason: string };

const no = (reason: string): HotPlan => ({ hot: false, reason });

export function planHot(live: Sources, next: Sources): HotPlan {
	const add: string[] = [];
	const changed = new Set<string>();
	for (const [path, text] of next) {
		if (!botModule(path)) continue;
		if (!live.has(path)) add.push(path);
		else if (live.get(path) !== text) changed.add(path);
	}
	if (!changed.size && !add.length) return { hot: true, replace: [], add: [] };

	const reader = new ModuleReader(next);
	const old = new ModuleReader(live);
	const running = [...next.keys()].filter((path) => botModule(path) && live.has(path));

	// Up through the modules that kept something from a changed one.
	const why = new Map<string, string>();
	const queue = [...changed];
	for (let path = queue.shift(); path; path = queue.shift()) {
		for (const user of running) {
			if (changed.has(user) || !old.facts(user).eager.has(path)) continue;
			changed.add(user);
			why.set(user, path);
			queue.push(user);
		}
	}

	// What the release changed itself first: that is the reason worth telling.
	const judged = [...changed].sort((a, b) => Number(why.has(a)) - Number(why.has(b)) || a.localeCompare(b));
	for (const path of judged) {
		const via = why.get(path);
		const about = via ? `${path} uses ${via} while it loads, and` : `${path} changed, and`;
		if (path === "index.js") return no(`${about} it is what starts the bot`);
		// The old code as well: what it started or filled is what would be left behind.
		for (const facts of [reader.facts(path), old.facts(path)]) {
			if (facts.blocks.length) return no(`${about} ${facts.blocks[0]}`);
			const kept = [...facts.state].find((name) => !MAY_START_OVER[path]?.includes(name));
			if (kept) return no(`${about} it keeps something in memory (${kept})`);
		}
		if (reader.facts(path).passesOn !== old.facts(path).passesOn) {
			return no(`${about} it passes on other exports of another module than before`);
		}
		for (const user of running) {
			const facts = old.facts(user);
			if (facts.importsLater.has(path)) return no(`${about} ${user} loads it with import()`);
			if (facts.handsOver.has(path)) return no(`${about} ${user} gave one of its functions to a listener`);
			const mutated = [...facts.mutates].find((m) => m.startsWith(`${path}#`));
			if (mutated) return no(`${about} ${user} changes its ${mutated.split("#")[1]}`);
		}
	}
	for (const path of add) {
		const { blocks } = reader.facts(path);
		if (blocks.length) return no(`${path} is new, and ${blocks[0]}`);
	}

	// Modules read while loading first, so the later ones read the new values.
	const order: string[] = [];
	const placed = new Set<string>();
	const place = (path: string) => {
		if (placed.has(path)) return;
		placed.add(path);
		for (const needed of reader.facts(path).eager) if (changed.has(needed)) place(needed);
		order.push(path);
	};
	for (const path of [...changed].sort()) place(path);
	return { hot: true, replace: order, add: add.sort() };
}

/** Every compiled module under a `dist`, by its path there. */
export function readDist(dir: string): Sources {
	const sources: Sources = new Map();
	for (const entry of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
		const path = entry.replaceAll("\\", "/");
		if (botModule(path)) sources.set(path, readFileSync(join(dir, entry), "utf8"));
	}
	return sources;
}

// Run by hot.ts: `bun hotPlan.ts <live dist> <new dist>` prints the plan.
if (require.main === module) {
	const [live, next] = process.argv.slice(2);
	console.log(JSON.stringify(planHot(readDist(live), readDist(next))));
}
