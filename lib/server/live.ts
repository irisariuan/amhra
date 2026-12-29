import { type LogEntry } from "../log/entry";
import { parsePlayerId, playerId, type PlayerRef } from "./playerPlan";

/**
 * The pure half of the dashboard's live connection (stream.ts): what may be
 * asked for, and what counts as news.
 */

export type Topic = ({ kind: "player" } & PlayerRef) | { kind: "logs" } | { kind: "status" };

/** More than any page watches at once. */
const MAX_TOPICS = 8;

/** Reads `?topics=player:<player id>,logs,status`; null when any of it makes no sense. */
export function parseTopics(value: unknown): Topic[] | null {
	if (typeof value !== "string") return null;
	const names = [...new Set(value.split(","))];
	if (names.length > MAX_TOPICS) return null;
	const topics: Topic[] = [];
	for (const name of names) {
		const player = name.startsWith("player:") ? parsePlayerId(name.slice("player:".length)) : null;
		if (player) topics.push({ kind: "player", ...player });
		else if (name === "logs" || name === "status") topics.push({ kind: name });
		else return null;
	}
	return topics;
}

export function topicName(topic: Topic) {
	return topic.kind === "player" ? `player:${playerId(topic)}` : topic.kind;
}

/** The clocks in one of a player's lanes. */
interface Lane {
	speed?: number;
	paused?: boolean;
	/** Standing still until its audio comes */
	stalled?: boolean;
	playing?: { positionMs: number } | null;
	dueInMs?: number | null;
}

interface Watched {
	queues?: Lane[];
	mix?: { tracks?: Lane[] };
}

/** One look at a player: when it was, and everything but its clocks as text. */
export interface PlayerLook {
	at: number;
	text: string;
	lanes: Lane[];
}

const CLOCKS = new Set(["positionMs", "dueInMs"]);

export function lookAt(data: Watched | null, at: number): PlayerLook {
	return {
		at,
		text: JSON.stringify(data, (key, value) => (CLOCKS.has(key) ? undefined : value)),
		// Copied: the lanes are compared with a later look
		lanes: [...(data?.queues ?? []), ...(data?.mix?.tracks ?? [])].map((lane) => ({
			speed: lane.speed,
			paused: lane.paused,
			stalled: lane.stalled,
			playing: lane.playing ? { positionMs: lane.playing.positionMs } : null,
			dueInMs: lane.dueInMs,
		})),
	};
}

/** Clocks may be this far from where the dashboard runs them to by itself. */
export const CLOCK_SLACK_MS = 750;

/**
 * Whether the dashboard has to hear about it. A song's position moves all the
 * time and the dashboard moves it along by itself, so that alone is no news;
 * a position that jumped (a seek, a stall) is.
 */
export function playerChanged(before: PlayerLook, now: PlayerLook): boolean {
	if (before.text !== now.text) return true;
	const passed = now.at - before.at;
	return now.lanes.some((lane, index) => {
		const then = before.lanes[index];
		const held = lane.paused === true;
		if (lane.playing && then?.playing) {
			const expected = then.playing.positionMs + (held || lane.stalled ? 0 : passed * (lane.speed ?? 1));
			if (Math.abs(lane.playing.positionMs - expected) > CLOCK_SLACK_MS) return true;
		}
		const due = typeof lane.dueInMs === "number";
		if (due !== (typeof then?.dueInMs === "number")) return true;
		if (due) {
			const expected = Math.max(0, (then?.dueInMs ?? 0) - (held ? 0 : passed));
			if (Math.abs((lane.dueInMs ?? 0) - expected) > CLOCK_SLACK_MS) return true;
		}
		return false;
	});
}

/** The names dashboards from before levels and areas know lines by. */
export function oldType(entry: LogEntry) {
	const web = entry.area === "dashboard";
	if (entry.level === "error") return web ? "experr" : "error";
	if (entry.level === "warn") return "errwn";
	return web ? "explog" : "dcblog";
}
