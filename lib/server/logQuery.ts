import z from "zod";
import { LOG_AREAS, LOG_LEVELS } from "../log/entry";

/** The most lines one answer has. */
export const MAX_LOG_PART = 200;

/**
 * What GET /api/log is asked for, a part at a time:
 *
 *     ?limit=100&before=<id>&q=<words>&level=warn&area=player&guild=<id>&names=player:Player,voice:Voice
 *
 * `names` are the areas as the reader sees them, so they can be searched for too.
 */
export const LogQuerySchema = z
	.object({
		limit: z.coerce.number().int().min(1).max(MAX_LOG_PART),
		before: z.coerce.number().int().positive().optional(),
		q: z.string().max(200).optional(),
		level: z.enum(LOG_LEVELS).optional(),
		area: z.enum(LOG_AREAS).optional(),
		guild: z.string().regex(/^\d{15,21}$/).optional(),
		names: z.string().max(1000).optional(),
	})
	.transform(({ limit, before, q, level, area, guild, names }) => ({
		limit,
		before,
		words: q?.toLowerCase().split(/\s+/).filter(Boolean),
		level,
		area,
		guildId: guild,
		areaNames: new Map((names?.split(",") ?? []).map((pair) => [pair.slice(0, pair.indexOf(":")), pair.slice(pair.indexOf(":") + 1)] as const)),
	}));

/** Reads `&lines=100` of a stream: how many lines of the log it begins with. Null: all, as older dashboards expect */
export function parseLines(value: unknown): number | null {
	const lines = typeof value === "string" ? Number(value) : Number.NaN;
	return Number.isInteger(lines) && lines > 0 ? Math.min(lines, MAX_LOG_PART) : null;
}
