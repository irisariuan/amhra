import { looksAltered, looksLikeCover, type SongInfo, workKey } from "../songInfoPlan";
import { cleanChannel, normalize, stripFeat, stripNoise } from "../songTitle";

/**
 * Whether two videos are of the same song: the record itself, a live take, a
 * remix, a cover, a lyric video, a sped-up upload, a karaoke version, …
 *
 * Pure. Where MusicBrainz knows both, it says so. Else the titles have to: they
 * are the same song when the song's name stands on its own in both titles and
 * its artist is named too. A name that is only a part of another ("Lemon" in
 * "Lemon Tree"), or the same name by someone else, is another song.
 */

/** A video, as the radio knows it. */
export interface SongVideo {
	title: string;
	channel: string;
	facts?: { info: SongInfo };
}

/** What a title says, worked out once: each video is compared with many. */
export interface ReadSong {
	info?: SongInfo;
	/** The whole title without what describes the upload. */
	key: string;
	/** The parts of the title that stand on their own. */
	parts: Set<string>;
	/** Title and channel as words, and the channel as one key. */
	title: string;
	channel: string;
	channelKey: string;
	cover: boolean;
	altered: boolean;
	/** "Part 2" and the like, which make it another song. */
	number: string;
	readings: { track: string; words: string; artist: string; singer: string; sure: boolean }[];
}

const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}";
/** Where one part of a title ends: brackets, quotes and dividers. A hyphen inside a Latin word is none. */
const BREAKS = new RegExp(
	`[()[\\]（）［］【】〔〕「」『』《》〈〉"“”|｜/／•·~〜:：]|(?<![\\p{L}\\p{N}])['‘’]|['‘’](?![\\p{L}\\p{N}])|_|\\s[-–—]|[-–—]\\s|(?<=[${CJK}])[-–—]|[-–—](?=[${CJK}])|\\s[x×]\\s`,
	"iu",
);
/** From here on a part describes the take or the upload: "Song Live at Wembley". */
const TAKE =
	/\s+((19|20)\d\d\s+)?(live|cover(ed)?|remix|karaoke|instrumental|nightcore|sped[\s-]up|speed up|slowed|reverb|8d|3d|acoustic|mashup|piano|guitar|off vocal|lyrics?|official|audio|m\/?v|music video|video|ver\.?|version|edit|extended|demo|remaster(ed)?|tour|concert|performance|ライブ|カバー|カラオケ|歌ってみた|歌詞|라이브|커버|가사|現場|翻唱|伴奏|歌词)(?![\p{L}\p{N}]).*$/iu;
/** A part made of only these names no song. */
const FILLER =
	/^(mv|pv|tv|hd|hq|4k|8k|3d|8d|amv|mad|fmv|ost|ktv|live|cover|covered|remix|karaoke|audio|video|musicvideo|official|officialvideo|officialaudio|officialmusicvideo|officiallyricvideo|lyric|lyrics|lyricvideo|version|ver|edit|remaster|remastered|instrumental|acoustic|slowed|reverb|spedup|nightcore|music|song|new|feat|ft|and|the|eng|engsub|topic|歌詞|歌词|中字|字幕|가사|라이브|커버|カバー|ライブ|カラオケ|歌ってみた|\d+)$/;

/** More takes that looksAltered does not know: on a tour, or someone playing or watching it. */
const TAKEN = /\b(tour|concert|piano|guitar|tutorial|reaction)\b|演唱會|演唱会|ツアー|콘서트|教學|教学/i;
/** "OST Part 2" counts the soundtrack's releases. */
const SOUNDTRACK = /\bost\b[\s.,-]*(part|pt|vol|volume)\.?\s*\d+/gi;
const NUMBER = /\b(?:part|pt|vol|volume|chapter|act)\.?\s*(\d+|[ivx]+)\b/i;

/** Letters and digits with single spaces between words, and one around, so that words are found whole. */
function spaced(text: string) {
	return ` ${text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim()} `;
}

/** Whether `text` (spaced) has `name` (spaced) as words of its own. Scripts without spaces only have to contain it. */
function has(text: string, name: string) {
	const word = name.trim();
	if (!word) return false;
	return /[\p{Script=Latin}\p{N}]/u.test(word) ? text.includes(name) : word.length > 1 && text.includes(word);
}

/** Whether every word of a name is there, in any order: "Yonezu Kenshi" is "Kenshi Yonezu". */
function names(text: string, name: string) {
	const words = name.trim().split(" ");
	return words.every((word) => has(text, ` ${word} `));
}

/** Words for the take, the release or the guests, not for the song. */
const ASIDE =
	/\b(version|ver|edit|mix|remix|explicit|clean|bonus|track|prod|produced|from|live|deluxe|feat|ft|featuring|with|official|video|clip|audio|lyrics?|m\/?v|subs?|remaster(ed)?|cover(ed)?|performance|teaser|ost|theme|opening|ending|demo|inst|instrumental|acoustic|session|tour|concert|single|album|full|short|take|karaoke|sped|slowed|reverb|nightcore)\b|版|字幕|歌詞|歌词|主題歌|主題曲|主题曲|バージョン|カバー|ライブ|カラオケ|歌ってみた|演唱會|演唱会|現場|伴奏|翻唱|가사|버전|커버|라이브|주제가|노래방/iu;

const latinOnly = (text: string) => text.replace(/[^\p{Script=Latin}\p{N}\p{P}\s]+/gu, " ").trim();
const otherOnly = (text: string) => text.replace(/[\p{Script=Latin}\p{N}\p{P}\s]+/gu, " ").trim();

/**
 * A name, and the same name in another script where both are there: "晴天 Sunny
 * Day", "밤편지(Through the Night)". Brackets in the same script are an aside:
 * two songs with "(Taylor's Version)" are not one song.
 */
function spellings(text: string): string[] {
	const plain = text.replace(/\s*[([（【][^)\]）】]*[)\]）】]\s*/g, " ").trim() || text;
	const inner = [...text.matchAll(/[([（]([^)\]）]+)[)\]）]/g)].map((match) => match[1]!);
	const latin = normalize(latinOnly(plain)).length > 1;
	const other = normalize(otherOnly(plain)).length > 1;
	const translated = inner.filter((name) => (latin ? !other && !normalize(latinOnly(name)) : !!normalize(latinOnly(name))));
	const split = latin && other ? [latinOnly(plain), otherOnly(plain)] : [];
	return [...new Set([plain, ...[...split, ...translated].filter((name) => !ASIDE.test(name))])].filter((name) => normalize(name));
}

/** Without brackets on the take and guests: a producer's or guest's channel is named there, but the song is not by them. */
const withoutAsides = (text: string) =>
	stripFeat(text.replace(/[([（]([^)\]）]*)[)\]）]/g, (all, inner: string) => (ASIDE.test(inner) ? " " : all)));

/** A name as it is, without guests, and without what follows about the take. */
function forms(text: string): string[] {
	// Cut inside a bracket, "感電 (Radio Edit)" would leave "感電 (Radio"
	const closed = (part: string) => part.replace(/\s*[([（][^)\]）]*$/, "");
	const plain = closed(stripFeat(text.trim()));
	const cut = closed(plain.replace(TAKE, ""));
	const whole = [text.trim(), plain].flatMap(spellings);
	if (cut === plain) return whole;
	// "感電 Radio Edit" leaves "感電 Radio": the Latin rest may be of the take, so it is no name by itself
	const other = normalize(otherOnly(cut)).length > 1 ? otherOnly(cut) : "";
	return [...whole, ...(other ? [cut, other] : spellings(cut))];
}

/** A song's name in quotes or such brackets, with the artist before it. */
const QUOTED = /^(.*?)\s*(?:[「『]([^」』]+)[」』]|【([^】]+)】|《([^》]+)》|["“]([^"”]+)["”]|(?<=\s)['‘]([^'’]+)['’](?![\p{L}]))/u;
/** Between artist and song outside brackets. */
const DIVIDERS = new RegExp(`\\s*_+\\s*|\\s+[-–—]+\\s*|\\s*[-–—]+\\s+|\\s*[|｜/／]\\s*|(?<=[${CJK}])[-–—]|[-–—](?=[${CJK}])`, "u");
/** Whether it says more than what kind of upload it is. */
const isName = (text: string) => !!normalize(text) && !FILLER.test(normalize(text));

/** The title without brackets that only describe the upload, as one key. */
function wholeKey(title: string) {
	const plain = title.replace(/[([【「]([^)\]】」]*)[)\]】」]/g, (all, inner: string) =>
		looksAltered(inner) || /official|lyric|video|audio|\bmv\b|m\/v|\bhd\b|4k|visuali[sz]er|remaster|歌詞|中字|字幕/i.test(inner) ? " " : all,
	);
	return normalize(stripFeat(plain.trim()).replace(/\s*[-|｜/]\s*(official|lyrics?|music video|audio|mv)\b.*$/i, ""));
}

export function readSong({ title, channel, facts }: SongVideo): ReadSong {
	const info = facts?.info;
	const cleaned = cleanChannel(channel);
	const singers = [cleaned, ...(info ? [info.mainArtist, ...info.artistNames] : [])]
		.flatMap(spellings)
		.filter((name) => normalize(name).length > 1);
	/** 2 when `text` is only the artist's name, 1 when the name is in it, else 0. */
	const isArtist = (text: string) => {
		const said = spaced(text);
		return Math.max(
			0,
			...singers.map((one) => {
				if (normalize(one) === normalize(text) || names(spaced(one), said)) return 2;
				return names(said, spaced(one)) ? 1 : 0;
			}),
		);
	};
	/** Every name `text` may be of a song. "感電 Kenshi Yonezu" has the artist in it again. */
	const songNames = (text: string) =>
		[text, singers.reduce((left, one) => left.replaceAll(one, " "), text)]
			.flatMap(forms)
			.filter((name) => isName(name) && isArtist(name) < 2);

	const readings = new Map<string, ReadSong["readings"][number]>();
	const add = (track: string, artist: string, sure: boolean) => {
		// The channel may have the artist's name in another script
		const by = [...spellings(artist), ...(sure && isArtist(artist) ? singers : [])];
		for (const name of songNames(track)) {
			for (const singer of by.filter((one) => normalize(one))) {
				const reading = { track: normalize(name), words: spaced(name), artist: spaced(singer), singer: normalize(singer), sure };
				const key = `${reading.track}|${reading.artist}`;
				if (!readings.get(key)?.sure) readings.set(key, reading);
			}
		}
	};
	if (info) for (const artist of [info.mainArtist, ...info.artistNames]) add(info.title, artist, true);
	const pair = (first: string, second: string) => {
		// "A - B" may be either way round, unless one is known to be the artist
		const difference = isArtist(withoutAsides(first)) - isArtist(withoutAsides(second));
		if (difference >= 0) add(second, first, difference > 0);
		if (difference <= 0) add(first, second, difference < 0);
	};
	const named = stripNoise(title.replace(/[([【][^)\]】]*[)\]】]/g, (part) => (isName(part) ? part : " ")));
	const quoted = named.match(QUOTED);
	const track = quoted?.slice(2).find(Boolean);
	const [first, second] = named.split(DIVIDERS).filter((part) => normalize(part));
	if (track && normalize(quoted![1]!)) pair(quoted![1]!, track);
	else if (track) add(track, cleaned, true);
	else if (first && second) pair(first, second);
	else add(named, cleaned, true);

	return {
		info,
		key: wholeKey(title),
		// The artist stays in: an unsure "A - B" needs both
		parts: new Set(
			title
				.split(BREAKS)
				.flatMap((part) => [...forms(part), ...songNames(part)])
				.filter(isName)
				.map(normalize),
		),
		title: spaced(title),
		channel: spaced(cleaned),
		channelKey: normalize(cleaned),
		cover: looksLikeCover(title),
		altered: looksAltered(title) || TAKEN.test(title),
		number: title.replace(SOUNDTRACK, " ").match(NUMBER)?.[1]?.toLowerCase() ?? "",
		readings: [...readings.values()],
	};
}

/** Whether `other` names the song that `song` is read as. */
function namesSong(song: ReadSong, other: ReadSong) {
	return song.readings.some(({ track, words, artist, singer, sure }) => {
		const alone = other.parts.has(track) || other.parts.has(singer + track) || other.parts.has(track + singer);
		// "Jay Chou Sunny Day guitar cover": nothing sets the name apart
		const inside = !alone && sure && other.altered && track.length > 1 && has(other.title, words);
		if (!alone && !inside) return false;
		// A cover often leaves out whose song it is
		if (alone && sure && other.cover) return true;
		return (
			other.parts.has(singer) ||
			other.channelKey === singer ||
			names(other.channel, artist) ||
			(sure && names(other.title, artist))
		);
	});
}

/** Whether two videos are of the same song, whichever take or upload each is. */
export function isSameSong(a: ReadSong, b: ReadSong): boolean {
	if (a.info && b.info && workKey(a.info) === workKey(b.info)) return true;
	if (a.number !== b.number) return false;
	const bySomeoneElse = !!a.info && !!b.info && a.info.artistId !== b.info.artistId;
	if (a.key && a.key === b.key && !bySomeoneElse) return true;
	return namesSong(a, b) || namesSong(b, a);
}
