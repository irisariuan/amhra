import type { Express, Response } from "express";
import bodyParser from "body-parser";
import { addedFont, addedFonts, addFont, describeFont, FontRefused, fontFile, fontSample, MAX_FONTS, MAX_LOOK, searchFonts } from "../addedFonts";
import { FONT_ID } from "../addedFontPlan";
import { Permission } from "../db/account";
import { logger } from "../log/logger";
import { colourByHand, dropFont, fontByHand, isColour, readFont, setColour, setFont, usesOf } from "../looks";
import { readSetting } from "../setting";
import { chooseAgain, chosenFont, knownSong } from "../songInfo";
import { pictureEndpoint } from "../voice/intentServer";
import { getYouTubeVideoId } from "../youtube";
import { auth, getRequestAccount } from "./auth";
import { byName } from "./songBanRoutes";

const log = logger("dashboard");

/**
 * How the player looks for everyone, set by hand: the font of an artist's song titles, the colour of an album,
 * and which fonts there are to pick from. For web admins with the GlobalSettings flag, as it is the same on every
 * server. The files of the fonts are for whoever may open the dashboard.
 */

const MBID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const STATUS: Record<FontRefused["reason"], number> = { unknown: 404, full: 409, there: 409, unreachable: 502, unusable: 422 };

/** Everything the editor shows, for the song it is open on. */
function view(url: unknown) {
	const videoId = typeof url === "string" ? getYouTubeVideoId(url) : null;
	const song = videoId ? knownSong(videoId) : null;
	return {
		/** Whether there is a model that can look at logos. */
		canChoose: !!pictureEndpoint(readSetting()),
		maxFonts: MAX_FONTS,
		maxLook: MAX_LOOK,
		fonts: Object.entries(addedFonts())
			.map(([id, { from: _from, by: _by, ...font }]) => ({ id, ...font, uses: usesOf(id) }))
			.sort((a, b) => a.name.localeCompare(b.name)),
		song:
			song && !song.altered
				? {
						artistId: song.artistId,
						artist: song.mainArtist,
						albumId: song.albumId ?? null,
						album: song.album ?? null,
						fontByHand: fontByHand(song.artistId),
						/** Null too while the model has not chosen. */
						fontChosen: chosenFont(song.artistId) ?? null,
						colour: colourByHand(song.albumId),
					}
				: null,
	};
}

export function registerLookRoutes(app: Express) {
	const jsonParser = bodyParser.json();
	const admin = auth(Permission.GlobalSettings, false);
	const who = (res: Response) => byName(getRequestAccount(res));
	const failed = (res: Response, what: string, error: unknown) => {
		if (error instanceof FontRefused) return res.status(STATUS[error.reason]).json({ error: error.reason });
		log.error(`Failed to ${what}`, { error });
		return res.sendStatus(500);
	};
	const nameIn = (body: { of?: unknown } | undefined) => (typeof body?.of === "string" ? body.of.slice(0, 200) : "");

	app.get("/api/admin/looks", admin, (req, res) => res.json(view(req.query.url)));

	app.post("/api/admin/looks/artist/:id", jsonParser, admin, (req, res) => {
		const id = String(req.params.id);
		const font = req.body?.font === null ? null : readFont(req.body?.font);
		if (!MBID.test(id) || font === undefined) return res.sendStatus(400);
		try {
			setFont(id, font, { of: nameIn(req.body), by: who(res) });
			log.info(`Title font of ${nameIn(req.body) || id} ${font ? `set to ${font.family}` : "left to the model again"} by account ${getRequestAccount(res)?.id}`);
			return res.sendStatus(200);
		} catch (error) {
			return failed(res, "save a title font", error);
		}
	});

	app.post("/api/admin/looks/album/:id", jsonParser, admin, (req, res) => {
		const id = String(req.params.id);
		const colour = req.body?.colour;
		if (!MBID.test(id) || (colour !== null && !isColour(colour))) return res.sendStatus(400);
		try {
			setColour(id, colour && colour.toLowerCase(), { of: nameIn(req.body), by: who(res) });
			log.info(`Player colour of ${nameIn(req.body) || id} ${colour ? `set to ${colour}` : "taken from the cover again"} by account ${getRequestAccount(res)?.id}`);
			return res.sendStatus(200);
		} catch (error) {
			return failed(res, "save a player colour", error);
		}
	});

	/** The model chooses again, for one artist or, without an id, for all. What was set by hand stays, except for that one artist's. */
	app.post("/api/admin/looks/again", jsonParser, admin, (req, res) => {
		const id = req.body?.artistId;
		if (id !== undefined && !MBID.test(String(id))) return res.sendStatus(400);
		try {
			if (id) setFont(id, null, { of: "", by: "" });
			chooseAgain(id ? { artistId: id } : "all");
			return res.sendStatus(200);
		} catch (error) {
			return failed(res, "have fonts chosen again", error);
		}
	});

	app.get("/api/admin/fonts/search", admin, async (req, res) => {
		try {
			const found = await searchFonts(String(req.query.q ?? "").slice(0, 80));
			return res.json(found.map((font) => ({ ...font, added: !!addedFont(font.id) })));
		} catch (error) {
			return failed(res, "search for fonts", error);
		}
	});

	app.get("/api/admin/fonts/:id/sample", admin, async (req, res) => {
		const id = String(req.params.id);
		if (!FONT_ID.test(id)) return res.sendStatus(400);
		try {
			const file = await fontSample(id);
			return file ? res.type("font/ttf").set("cache-control", "private, max-age=86400").send(file) : res.sendStatus(404);
		} catch (error) {
			return failed(res, "show a sample of a font", error);
		}
	});

	app.post("/api/admin/fonts", jsonParser, admin, async (req, res) => {
		const id = String(req.body?.id ?? "");
		if (!FONT_ID.test(id)) return res.sendStatus(400);
		try {
			const { name, version } = await addFont(id, who(res));
			log.info(`Font ${name} ${version} added by account ${getRequestAccount(res)?.id}`);
			return res.json({ id });
		} catch (error) {
			return failed(res, "add a font", error);
		}
	});

	app.post("/api/admin/fonts/:id", jsonParser, admin, (req, res) => {
		const look = typeof req.body?.look === "string" ? req.body.look.replace(/\s+/g, " ").trim() : "";
		if (!look || look.length > MAX_LOOK) return res.sendStatus(400);
		try {
			return res.sendStatus(describeFont(String(req.params.id), look) ? 200 : 404);
		} catch (error) {
			return failed(res, "describe a font", error);
		}
	});

	app.delete("/api/admin/fonts/:id", admin, (req, res) => {
		const id = String(req.params.id);
		try {
			if (!dropFont(id)) return res.sendStatus(404);
			chooseAgain({ family: `added:${id}` });
			log.info(`Font ${id} removed by account ${getRequestAccount(res)?.id}`);
			return res.sendStatus(200);
		} catch (error) {
			return failed(res, "remove a font", error);
		}
	});

	/** With its version in the address, so a browser never has to ask again. */
	app.get("/api/fonts/:id/:version/:file", auth(Permission.User), async (req, res) => {
		const file = String(req.params.file);
		try {
			const found = await fontFile(String(req.params.id), file);
			if (!found) return res.sendStatus(404);
			return res.type(file.endsWith(".css") ? "text/css" : "font/woff2").set("cache-control", "private, max-age=31536000, immutable").send(found);
		} catch (error) {
			return failed(res, "send a font", error);
		}
	});
}
