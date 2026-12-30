/**
 * Reading the song and artist out of a YouTube title, and telling whether two
 * names are the same. Pure: shared by the lyrics lookup (lib/lyrics.ts) and the
 * MusicBrainz one (lib/songInfo.ts).
 */

// Bracketed asides that describe the upload rather than the song
const NOISE =
	/official|video|audio|lyrics?|visuali[sz]er|music|\bmv\b|\bm\/v\b|\bpv\b|\bhd\b|\bhq\b|\b4k\b|\b1080p\b|remaster(ed)?|topic|歌詞|字幕|中字|動態|color coded|eng|rom|full ver/i;
const BRACKETS = /\(([^)]*)\)|\[([^\]]*)\]|【([^】]*)】|〔([^〕]*)〕/g;
const QUOTES = /[「『]([^」』]+)[」』]/;
export const SEPARATORS = /\s+[-–—|_]\s+|\s*[｜－]\s*/;
/** Brackets as wide as a Japanese letter. They mean the same as the others. */
const WIDE = /[（）［］｛｝]/g;

/** A title without the words about the upload. */
export function stripNoise(text: string) {
	return text
		.replace(WIDE, (bracket) => bracket.normalize("NFKC"))
		.replace(BRACKETS, (whole, ...groups: (string | undefined)[]) => {
			const inner = groups.slice(0, 4).find((g) => g !== undefined) ?? "";
			return NOISE.test(inner) ? " " : whole;
		})
		.replace(/\b(official\s+)?(music\s+)?(video|audio|mv)\b\s*$/i, "")
		// What led to those words: "Song / Artist：MUSIC VIDEO"
		.replace(/\s*[：:|｜／/]\s*$/, "")
		.replace(/\s+/g, " ")
		.trim();
}

export function stripFeat(text: string) {
	return text
		.replace(/\s*[([]?\s*\b(feat|ft|featuring)\b\.?.*$/i, "")
		.trim();
}

export function cleanChannel(channel: string) {
	return channel
		.replace(/\s*-\s*Topic$/i, "")
		.replace(/VEVO$/i, "")
		.replace(/\s*(official|官方)(\s+(channel|youtube))?\s*$/i, "")
		.trim();
}

export interface TitleGuess {
	track: string;
	artist?: string;
}

/**
 * Plausible (track, artist) readings of a video title, best first.
 *
 * "A - B" is read both ways round, since uploads use either order; a quoted
 * 「title」 is the usual Japanese convention; and the channel stands in for
 * the artist when the title names none, which is exactly the shape of the
 * auto-generated "Artist - Topic" uploads.
 */
export function guessTitle(title: string, channel?: string): TitleGuess[] {
	const cleaned = stripNoise(title);
	const artistFromChannel = channel ? cleanChannel(channel) : undefined;
	const guesses: TitleGuess[] = [];

	const quoted = cleaned.match(QUOTES);
	if (quoted) {
		const before = stripNoise(cleaned.slice(0, quoted.index)).trim();
		guesses.push({
			track: quoted[1].trim(),
			artist: before || artistFromChannel,
		});
	}

	const parts = cleaned.split(SEPARATORS).map((p) => p.trim()).filter(Boolean);
	if (parts.length >= 2) {
		const [first, second] = parts;
		guesses.push({ track: stripFeat(second), artist: stripFeat(first) });
		guesses.push({ track: stripFeat(first), artist: stripFeat(second) });
	}

	guesses.push({ track: stripFeat(cleaned), artist: artistFromChannel });

	const seen = new Set<string>();
	return guesses.filter((g) => {
		const key = `${normalize(g.track)}|${normalize(g.artist ?? "")}`;
		if (!g.track || seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** Letters and digits only, lowercase, so the same name written differently is equal. */
export function normalize(text: string) {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[\s\p{P}\p{S}]+/gu, "");
}

/** 2 when they are the same name, 1 when one is in the other, else 0. */
export function loosely(a: string, b: string) {
	const x = normalize(a);
	const y = normalize(b);
	if (!x || !y) return 0;
	if (x === y) return 2;
	return x.includes(y) || y.includes(x) ? 1 : 0;
}
