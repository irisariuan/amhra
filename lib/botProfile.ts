import { ActivityType, type ActivityOptions, type PresenceData } from "discord.js";
import { z } from "zod";
import type { Presence } from "../rust/amhra-fleet/bindings/fleet";
import { settingStore } from "./settingStore";

/**
 * How the main bot and its helpers show in Discord: the dot by the name
 * (online, idle, do not disturb, invisible) and the line under it ("Listening
 * to …", a custom status). Set from the dashboard by web admins with the
 * BotProfile flag, applied live, and kept in data/botPresence.json so a
 * restart shows the same.
 *
 * Three kinds of entry: `main` for the main bot, `helpers` for every helper,
 * and a helper's own id for one that should look different from the rest.
 * Nothing stored means online with no activity, as before this existed.
 */

export const PRESENCE_STATUSES = ["online", "idle", "dnd", "invisible"] as const;
export const ACTIVITY_KINDS = ["playing", "streaming", "listening", "watching", "custom", "competing"] as const;

/** Discord cuts an activity's name and a custom status at 128 characters. */
const MAX_TEXT = 128;
/** Discord shows "Streaming" only for these; anything else reads as Playing. */
const STREAM_URL = /^https:\/\/(www\.)?(twitch\.tv|youtube\.com|youtu\.be)\//i;

export const presenceSchema = z
	.object({
		status: z.enum(PRESENCE_STATUSES),
		activity: z
			.object({
				kind: z.enum(ACTIVITY_KINDS),
				text: z.string().trim().min(1).max(MAX_TEXT),
				url: z.string().trim().max(512).optional(),
			})
			.nullable(),
	})
	.superRefine((value, ctx) => {
		const activity = value.activity;
		if (!activity?.url) return;
		if (activity.kind !== "streaming") {
			ctx.addIssue({ code: "custom", path: ["activity", "url"], message: "only-streaming-has-a-url" });
		} else if (!STREAM_URL.test(activity.url)) {
			ctx.addIssue({ code: "custom", path: ["activity", "url"], message: "not-a-stream-url" });
		}
	});

/** Checked here and by the fleet's own type, so the two cannot drift apart. */
type SameShape<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sameShape: SameShape<z.infer<typeof presenceSchema>, Presence> = true;
void sameShape;

export type { Presence };

/** Who an entry is for: the main bot, every helper, or one helper by id. */
export type PresenceTarget = "main" | "helpers" | (string & {});

const store = settingStore<{ presence: Presence }>("data/botPresence.json");
export const useBotPresenceFile = store.use;

/** What is stored for exactly this target, without falling back. */
export function storedPresence(target: PresenceTarget): Presence | null {
	return store.get(target).presence ?? null;
}

/** Store a presence, or take it back out with null. */
export function savePresence(target: PresenceTarget, presence: Presence | null) {
	store.replace(target, presence ? { presence } : {});
}

/** Every helper's own entry, by helper id. */
export function helperOverrides(): Record<string, Presence> {
	const overrides: Record<string, Presence> = {};
	for (const [id, entry] of Object.entries(store.all())) {
		if (id !== "main" && id !== "helpers" && entry.presence) overrides[id] = entry.presence;
	}
	return overrides;
}

/** What one helper shows: its own entry, else the one for every helper. */
export function helperPresence(helperId: string): Presence | null {
	return storedPresence(helperId) ?? storedPresence("helpers");
}

const ACTIVITY_TYPE: Record<(typeof ACTIVITY_KINDS)[number], ActivityType> = {
	playing: ActivityType.Playing,
	streaming: ActivityType.Streaming,
	listening: ActivityType.Listening,
	watching: ActivityType.Watching,
	custom: ActivityType.Custom,
	competing: ActivityType.Competing,
};

/** A presence as discord.js takes it. Null is plain online, no activity. */
export function discordPresence(presence: Presence | null): PresenceData {
	if (!presence) return { status: "online", activities: [] };
	const activity = presence.activity;
	const activities: ActivityOptions[] = [];
	if (activity?.text.trim()) {
		if (activity.kind === "custom") {
			// Discord shows a custom status's `state`; its name must be this.
			activities.push({ type: ActivityType.Custom, name: "Custom Status", state: activity.text });
		} else {
			activities.push({
				type: ACTIVITY_TYPE[activity.kind],
				name: activity.text,
				...(activity.kind === "streaming" && activity.url ? { url: activity.url } : {}),
			});
		}
	}
	return { status: presence.status, activities };
}

/** Show the main bot's stored presence. Called on every fresh login and on change. */
export function applyMainPresence(client: { user: { setPresence(data: PresenceData): unknown } | null }) {
	client.user?.setPresence(discordPresence(storedPresence("main")));
}

/**
 * A picture for a bot's avatar or banner, as the dashboard sends it: a data
 * URL of a PNG, JPEG, GIF or WebP. Discord takes the same form.
 */
export const IMAGE_DATA_URL = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/;
/** Discord refuses avatars over 10 MiB; base64 is a third larger. */
export const MAX_IMAGE_CHARS = Math.ceil((10 * 1024 * 1024 * 4) / 3) + 64;

export const profileSchema = z
	.object({
		/** Discord: 2 to 32 characters, and only twice an hour. */
		username: z.string().trim().min(2).max(32).optional(),
		/** A data URL, or null to go back to Discord's default. */
		avatar: z.string().max(MAX_IMAGE_CHARS).regex(IMAGE_DATA_URL).nullable().optional(),
		banner: z.string().max(MAX_IMAGE_CHARS).regex(IMAGE_DATA_URL).nullable().optional(),
	})
	.refine((value) => value.username !== undefined || value.avatar !== undefined || value.banner !== undefined, {
		message: "nothing-to-change",
	});
export type ProfileChange = z.infer<typeof profileSchema>;

/** As the dashboard may send it: "main" copies the main bot's picture to a helper. */
const imageOrMain = z.union([z.literal("main"), z.string().max(MAX_IMAGE_CHARS).regex(IMAGE_DATA_URL)]).nullable().optional();
const pictureOrNameSchema = z
	.object({
		username: z.string().trim().min(2).max(32).optional(),
		avatar: imageOrMain,
		banner: imageOrMain,
		description: z.never().optional(),
	})
	.refine((value) => value.username !== undefined || value.avatar !== undefined || value.banner !== undefined, {
		message: "nothing-to-change",
	});
export type ProfileRequest = z.infer<typeof pictureOrNameSchema>;

/** Discord refuses a longer description. */
export const MAX_DESCRIPTION = 400;
/**
 * The text under "About me", which may be empty. Discord keeps it on the app
 * and not the user, so it goes by itself: with a name or picture in the same
 * request, one could be taken and the other refused.
 */
const descriptionSchema = z.object({
	description: z.string().trim().max(MAX_DESCRIPTION),
	username: z.never().optional(),
	avatar: z.never().optional(),
	banner: z.never().optional(),
});
/** Either names and pictures, or the description. */
export const profileRequestSchema = z.union([descriptionSchema, pictureOrNameSchema]);

/** The main bot's picture hashes, for copying them to a helper. */
export interface MainPictures {
	userId: string;
	avatar: string | null;
	banner: string | null;
}

/**
 * Turn "main" in a change into the main bot's own picture, as a data URL, or
 * null where the main bot has none (so the helper goes back to Discord's).
 */
export async function resolveFromMain(
	change: ProfileRequest,
	main: MainPictures,
	fetcher: typeof fetch = fetch,
): Promise<ProfileChange> {
	const out: ProfileChange = { ...change } as ProfileChange;
	for (const field of ["avatar", "banner"] as const) {
		if (change[field] !== "main") continue;
		const hash = main[field];
		out[field] = hash ? await downloadPicture(field, main.userId, hash, fetcher) : null;
	}
	return out;
}

async function downloadPicture(field: "avatar" | "banner", userId: string, hash: string, fetcher: typeof fetch) {
	const ext = hash.startsWith("a_") ? "gif" : "png";
	const url = `https://cdn.discordapp.com/${field}s/${userId}/${hash}.${ext}?size=1024`;
	const response = await fetcher(url, { signal: AbortSignal.timeout(15_000) });
	if (!response.ok) throw new Error(`Could not download the main bot's ${field} (${response.status})`);
	const type = response.headers.get("content-type")?.split(";")[0] ?? `image/${ext}`;
	const bytes = Buffer.from(await response.arrayBuffer());
	const dataUrl = `data:${type};base64,${bytes.toString("base64")}`;
	if (!IMAGE_DATA_URL.test(dataUrl) || dataUrl.length > MAX_IMAGE_CHARS) {
		throw new Error(`The main bot's ${field} is not a picture Discord takes`);
	}
	return dataUrl;
}

/** Why Discord refused a profile change, for the dashboard to show. */
export class ProfileRefused extends Error {
	constructor(
		readonly status: number,
		readonly discordMessage: string,
		readonly retryAfter: number | null,
	) {
		super(`Discord refused the profile change (${status}): ${discordMessage}`);
	}
}

/** Discord did not answer in time: the change may or may not have been made. */
export class ProfileTimedOut extends Error {
	constructor() {
		super("Discord did not answer the profile change in time; it may have been applied");
	}
}

/**
 * Change a helper's name, avatar or banner over Discord's REST API with its
 * own token. The fleet hears the result as USER_UPDATE and shows it.
 */
export async function editHelperProfile(
	token: string,
	change: ProfileChange,
	fetcher: typeof fetch = fetch,
): Promise<{ username: string; avatar: string | null }> {
	const body = await patchDiscord("/users/@me", token, change, fetcher);
	return { username: String(body.username ?? ""), avatar: (body.avatar as string | null) ?? null };
}

/** Change a bot's description ("About me") with its own token. */
export async function editDescription(token: string, description: string, fetcher: typeof fetch = fetch) {
	await patchDiscord("/applications/@me", token, { description }, fetcher);
}

async function patchDiscord(path: string, token: string, change: object, fetcher: typeof fetch) {
	const response = await fetcher(`https://discord.com/api/v10${path}`, {
		method: "PATCH",
		headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify(change),
		// A stuck connection must not hold the dashboard's request forever
		signal: AbortSignal.timeout(15_000),
	}).catch((error: unknown) => {
		// Discord may have made the change and only answered late
		if (error instanceof Error && error.name === "TimeoutError") throw new ProfileTimedOut();
		throw error;
	});
	const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
	if (!response.ok) throw refusal(response.status, body);
	return body;
}

/** Turn Discord's error body into one line a person can read. */
export function refusal(status: number, body: Record<string, unknown>): ProfileRefused {
	const retryAfter = typeof body.retry_after === "number" ? body.retry_after : null;
	// Field errors sit under errors.<field>._errors[].message
	const errors = body.errors as Record<string, { _errors?: { message?: string }[] }> | undefined;
	const fieldMessage = errors
		? Object.values(errors)
				.flatMap((field) => field?._errors ?? [])
				.map((error) => error.message)
				.filter(Boolean)
				.join(" ")
		: "";
	const message = fieldMessage || (typeof body.message === "string" ? body.message : `HTTP ${status}`);
	return new ProfileRefused(status, message, retryAfter);
}

/**
 * Something only Discord's REST API tells about a bot, read with the bot's own
 * token. Kept a minute, and dropped as soon as the dashboard changes it.
 */
const KEEP_MS = 60_000;

function cachedRead<V>(path: string, pick: (body: Record<string, unknown>) => V) {
	const kept = new Map<string, { value: V; at: number }>();
	// Bumped on every forget, so a read that raced a change is not cached
	const generations = new Map<string, number>();

	/** Null when it could not be read; the page still loads without it */
	async function read(id: string, token: string | null, fetcher: typeof fetch = fetch, now = Date.now()): Promise<V | null> {
		const cached = kept.get(id);
		if (cached && now - cached.at < KEEP_MS) return cached.value;
		if (!token) return null;
		const generation = generations.get(id) ?? 0;
		try {
			const response = await fetcher(`https://discord.com/api/v10${path}`, {
				headers: { Authorization: `Bot ${token}` },
				signal: AbortSignal.timeout(5_000),
			});
			if (!response.ok) return cached?.value ?? null;
			const value = pick((await response.json()) as Record<string, unknown>);
			if ((generations.get(id) ?? 0) === generation) kept.set(id, { value, at: now });
			return value;
		} catch {
			return cached?.value ?? null;
		}
	}

	function forget(id: string) {
		kept.delete(id);
		generations.set(id, (generations.get(id) ?? 0) + 1);
	}

	return { read, forget };
}

// The gateway does not reliably carry banners
const banners = cachedRead("/users/@me", (body) => (body.banner as string | null | undefined) ?? null);
/** A helper's banner hash. */
export const helperBanner = banners.read;
/** Forget a helper's cached banner, after a change or on removal. */
export const forgetHelperBanner = banners.forget;

const descriptions = cachedRead("/applications/@me", (body) => String(body.description ?? ""));
/** A bot's description, by "main" or the helper's id. Empty when it has none, null when unknown. */
export const botDescription = descriptions.read;
export const forgetBotDescription = descriptions.forget;
