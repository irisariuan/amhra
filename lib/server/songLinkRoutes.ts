import type { Account } from "@prisma/client";
import type { Express, Response } from "express";
import bodyParser from "body-parser";
import { makeCooldown } from "../aiReviewPlan";
import { hasPermission, Permission } from "../db/account";
import { logger } from "../log/logger";
import { musicNames } from "../youtubeLyrics";
import { canSearchSongs, findSongs, matchedSong, songToLink } from "../songInfo";
import { guessOf, type SongInfo, type SongQuery } from "../songInfoPlan";
import { adminLink, linkedVideos, linkFor, optionsFor, recommended, saidBy, sayLink, setLink } from "../songLinks";
import { getVideoInfo } from "../voice/core";
import { auth, getRequestAccount } from "./auth";
import { discordIdOf } from "./playerAccess";
import { nudgePlayers } from "./stream";

const log = logger("dashboard");

/**
 * Linking a video to a song of the database by hand (lib/songLinks.ts): whoever may open the dashboard, and whose
 * Discord user is known, links it for themselves and has a say in what is recommended to others. Web admins
 * with the GlobalSettings flag set it for everyone. How many people picked a song is told, never who.
 */

const VIDEO_ID = /^[\w-]{11}$/;
const RECORDING = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_TYPED = 200;
/** Between two searches of one account: each asks the database twice, which answers once a second. */
const SEARCH_COOLDOWN_MS = 1_000;

const shownSong = ({ recording, title, artist, album, albumId, year }: SongInfo) => ({
	recording,
	title,
	artist,
	album: album ?? null,
	year: year ?? null,
	/** Of its album; whether that has a cover is not known */
	coverId: albumId ?? null,
	url: `https://musicbrainz.org/recording/${recording}`,
});

const maySet = (account: Account | null) => !!account && account.type === "web" && hasPermission(account, Permission.GlobalSettings);

/** How long the window waits for the names on YouTube Music, which only say what to search for first. */
const NAMES_WAIT_MS = 2_500;

/** What YouTube Music calls a video, or nothing when that takes too long. */
export async function namesSoon(id: string, waitMs = NAMES_WAIT_MS): Promise<SongQuery["musicNames"]> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<undefined>((resolve) => {
		timer = setTimeout(resolve, waitMs, undefined);
	});
	const music = await Promise.race([musicNames(id), late]);
	clearTimeout(timer);
	return music?.names;
}

/** The video as the match needs it, or null when there is none. */
async function videoOf(id: string): Promise<SongQuery | null> {
	const video = (await getVideoInfo(`https://www.youtube.com/watch?v=${id}`).catch(() => null))?.video_details;
	return video ? { id, title: video.title ?? "", channel: video.channel?.name, durationInSec: video.durationInSec } : null;
}

/** All there is to show of a video's link to one person. */
export function linkView(video: SongQuery, person: string | null, admin: boolean) {
	const auto = matchedSong(video.id);
	const options = optionsFor(video.id, auto);
	const { song, by } = linkFor(video.id, auto, person);
	const said = person ? saidBy(video.id, person) : null;
	const best = recommended(options);
	const guess = guessOf(video);
	return {
		video: { id: video.id, title: video.title, channel: video.channel ?? null },
		canSearch: canSearchSongs(),
		/** Who they are on Discord is known, so what they say can be kept */
		canLink: !!person,
		canSet: admin,
		song: song && shownSong(song),
		by,
		mine: said?.pick ?? null,
		reported: said?.wrong ?? [],
		/** Whether an admin chose for everyone */
		set: !!adminLink(video.id),
		options: options.map(({ song, picks, reports, auto }) => ({ ...shownSong(song), picks, reports, auto, recommended: song.recording === best })),
		/** What to search for first */
		guess: { title: guess?.track ?? video.title, artist: guess?.artist ?? video.channel ?? "" },
	};
}

export function registerSongLinkRoutes(app: Express) {
	const jsonParser = bodyParser.json();
	const cooldown = makeCooldown(SEARCH_COOLDOWN_MS);
	const answer = async (res: Response, video: SongQuery) => {
		const account = getRequestAccount(res);
		return res.json(linkView(video, account && (await discordIdOf(account)), maySet(account)));
	};
	const failed = (res: Response, what: string, error: unknown) => {
		log.error(`Failed to ${what}`, { error });
		return res.sendStatus(500);
	};
	/** The song a request names, once found. Answers the request when it is not. */
	const songIn = async (res: Response, video: SongQuery, recording: unknown) => {
		if (typeof recording !== "string" || !RECORDING.test(recording)) return void res.sendStatus(400);
		const song = await songToLink(video, recording);
		if (song === undefined) return void res.status(502).json({ error: "unreachable" });
		if (!song) return void res.status(404).json({ error: "unknown-song" });
		return song;
	};

	app.get("/api/song-links/:videoId", auth(Permission.User), async (req, res) => {
		const id = String(req.params.videoId);
		if (!VIDEO_ID.test(id)) return res.sendStatus(400);
		try {
			const [video, names] = await Promise.all([videoOf(id), canSearchSongs() ? namesSoon(id) : undefined]);
			return video ? await answer(res, { ...video, musicNames: names }) : res.status(404).json({ error: "unknown-video" });
		} catch (error) {
			return failed(res, "show a song's link", error);
		}
	});

	app.get("/api/song-links/:videoId/search", auth(Permission.User), async (req, res) => {
		const id = String(req.params.videoId);
		const [title, artist] = [req.query.title, req.query.artist].map((text) => (typeof text === "string" ? text.slice(0, MAX_TYPED).trim() : ""));
		if (!VIDEO_ID.test(id) || (!title && !artist)) return res.sendStatus(400);
		if (!canSearchSongs()) return res.status(409).json({ error: "off" });
		if (!cooldown.take(getRequestAccount(res)!.id)) return res.status(429).json({ error: "too-soon" });
		try {
			const video = await videoOf(id);
			if (!video) return res.status(404).json({ error: "unknown-video" });
			const songs = await findSongs(video, title!, artist!);
			return songs ? res.json(songs.map(shownSong)) : res.status(502).json({ error: "unreachable" });
		} catch (error) {
			return failed(res, "search for songs", error);
		}
	});

	/** `pick` links it for them, `wrong` reports a song it is linked to, and `null` takes back what they said. */
	app.post("/api/song-links/:videoId", jsonParser, auth(Permission.User), async (req, res) => {
		const id = String(req.params.videoId);
		const { pick, wrong } = (req.body ?? {}) as Record<string, unknown>;
		if (!VIDEO_ID.test(id) || (pick !== null && !!pick === !!wrong)) return res.sendStatus(400);
		try {
			const person = await discordIdOf(getRequestAccount(res)!);
			if (!person) return res.status(409).json({ error: "discord-not-linked" });
			const video = await videoOf(id);
			if (!video) return res.status(404).json({ error: "unknown-video" });
			let what: Parameters<typeof sayLink>[2] = null;
			if (wrong) {
				// Only what it is linked to, or was recommended
				if (!optionsFor(id, matchedSong(id)).some(({ song }) => song.recording === wrong)) return res.status(404).json({ error: "unknown-song" });
				what = { wrong: wrong as string };
			} else if (pick) {
				const song = await songIn(res, video, pick);
				if (!song) return;
				what = { pick: song };
			}
			// Asked last, as an admin may have set it meanwhile. What they said before can always be taken back
			if (what && adminLink(id)) return res.status(409).json({ error: "set-by-admin" });
			if (!sayLink(video, person, what)) return res.status(409).json({ error: "full" });
			nudgePlayers();
			return await answer(res, video);
		} catch (error) {
			return failed(res, "save a song's link", error);
		}
	});

	/** For everyone: `pick` is a song, null for none of them, or left out to leave it to people again. */
	app.post("/api/song-links/:videoId/everyone", jsonParser, auth(Permission.GlobalSettings, false), async (req, res) => {
		const id = String(req.params.videoId);
		const pick = (req.body ?? {}).pick as unknown;
		if (!VIDEO_ID.test(id)) return res.sendStatus(400);
		try {
			const video = await videoOf(id);
			if (!video) return res.status(404).json({ error: "unknown-video" });
			const song = pick ? await songIn(res, video, pick) : (pick as null | undefined);
			if (pick && !song) return;
			const account = getRequestAccount(res);
			setLink(video, song);
			log.info(`Song of ${id} ${song ? `set to ${song.recording}` : song === null ? "set to none" : "left to people again"} for everyone by account ${account?.id}`);
			nudgePlayers();
			return await answer(res, video);
		} catch (error) {
			return failed(res, "set a song's link for everyone", error);
		}
	});

	/** The videos somebody linked or reported, for admins to look through. */
	app.get("/api/admin/song-links", auth(Permission.GlobalSettings, false), (_req, res) =>
		res.json(linkedVideos(matchedSong).map(({ shown, ...video }) => ({ ...video, song: shown && shownSong(shown) }))),
	);
}
