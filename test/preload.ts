import { existsSync } from "node:fs";
import { provideSetting } from "../lib/setting";

/**
 * data/setting.json is written by the setup tool and gitignored, but
 * readSetting() throws without it, and tests reach it through
 * lib/voice/nativeBinary.ts. Without one, as on a fresh checkout or in CI,
 * they start from no settings: defaults are all they need.
 */
if (!existsSync(`${process.cwd()}/data/setting.json`)) provideSetting({});

/**
 * The supervisor tests each release with the bot's .env loaded. With real
 * Spotify keys in it, musicLinks.test.ts would ask the Web API rather than the
 * embed page it expects, and fail a good release.
 */
delete process.env.SPOTIFY_CLIENT_ID;
delete process.env.SPOTIFY_CLIENT_SECRET;
// Nor should a test connect to a real proxy.
delete process.env.YOUTUBE_PROXIES;
// Nor ask MusicBrainz, which allows one request a second on average (songInfo.test.ts turns it on).
process.env.MUSICBRAINZ = "0";
// Nor look for covers at Apple (movingCover.test.ts turns it on).
process.env.MOVING_COVERS = "0";
