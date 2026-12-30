import { describe, expect, test } from "bun:test";
import type { SongInfo } from "../lib/songInfoPlan";
import { isSameSong, readSong } from "../lib/voice/sameSong";

/** Titles as YouTube really has them, "title | channel". */
function song(line: string, info?: Partial<SongInfo>) {
	const at = line.lastIndexOf(" | ");
	const facts = info && {
		info: { recording: "r", title: "", artist: "", mainArtist: "", artistId: "", artistNames: [], ...info },
	};
	return readSong({ title: line.slice(0, at), channel: line.slice(at + 3), ...(facts ? { facts } : {}) });
}
const same = (a: string, b: string) => isSameSong(song(a), song(b));

const VERSIONS: Record<string, string[]> = {
	"Billie Eilish - BIRDS OF A FEATHER (Official Lyric Video) | BillieEilishVEVO": [
		"Billie Eilish - The Making of 'BIRDS OF A FEATHER' | Vevo Footnotes | Billie Eilish",
		"Billie Eilish - BIRDS OF A FEATHER (Karaoke Version) | Sing King",
		"Billie Eilish - BIRDS OF A FEATHER / Перевод | IXXMAYY Translate",
		"birds of a feather - billie eilish (sped up) | someone",
		"Birds of a Feather | Billie Eilish - Topic",
	],
	"Kenshi Yonezu - Lemon | Kenshi Yonezu  米津玄師": [
		"Lemon - 米津玄師｜歌詞あり | J -KARAOKE",
		"Lemon/ Kenshi Yonezu  - lyrics [Kanji, Romaji, ENG] | Hollow of Japan",
		"Lemon(檸檬) - 米津玄師 2023 TOUR 空想【中日字幕】 | 米津玄師",
		"Kenshi Yonezu - Lemon Live [Thaisub/แปลไทย] | Sitthiphon Phala",
		"Lemon – Yonezu Kenshi (Romaji Karaoke with guide) | KARAOKE UtaCchaO",
		"【女性が歌う】Lemon/米津玄師(Full Covered by コバソロ & 春茶) | kobasolo",
	],
	"周杰倫 Jay Chou【晴天 Sunny Day】-Official Music Video | 周杰倫 Jay Chou": [
		"【高音質】周杰倫-晴天 | Peculiar音樂",
		"周杰倫 Jay Chou 晴天 Sunny Day 鋼琴教學 Synthesia 琴譜 | LouisLiao",
		"(Japanese Version)【晴天】Jay Chou Cover 日語版 | JIN",
	],
	"[MV] IU(아이유) _ Through the Night(밤편지) | 1theK (원더케이)": [
		"아이유 (アイユー)－「밤편지 THROUGH THE NIGHT」 [LYRICS] 가사 한국어 | 쎈언니",
		"Through the Night - IU Lyrics [Han,Rom,Eng] | TamTam Lyrics",
		"[IU] Through the Night(밤편지) Concert Live Clip (@ 2017 Tour ‘Palette’) | 1theK (원더케이)",
	],
};

const DIFFERENT = [
	"Billie Eilish - BLUE (Official Lyric Video) | Billie Eilish",
	"米津玄師 - 感電   Kenshi Yonezu - KANDEN | Kenshi Yonezu  米津玄師",
	"米津玄師  - 馬と鹿   Kenshi Yonezu - Uma to Shika | Kenshi Yonezu  米津玄師",
	"米津玄師  - Flamingo / Kenshi Yonezu | Kenshi Yonezu  米津玄師",
	"周杰倫 Jay Chou【七里香 Orange Jasmine】-Official Music Video | 周杰倫 Jay Chou",
	"[MV] IU(아이유) _ Palette(팔레트) (Feat. G-DRAGON) | 1theK (원더케이)",
	"[MV] IU(아이유)_LILAC(라일락) | 1theK (원더케이)",
	"IU(아이유) _ YOU&I(너랑 나) (Performance ver.) | 1theK (원더케이)",
	"Fools Garden - Lemon Tree | Fools Garden",
	"N.E.R.D & Rihanna - Lemon | NERDVEVO",
	"Adele - Hello | AdeleVEVO",
	"Adele - Hello Again | AdeleVEVO",
	"Lionel Richie - Hello | LionelRichieVEVO",
	"Metallica - The Unforgiven | Metallica",
	"Metallica - The Unforgiven II | Metallica",
];

describe("the same song", () => {
	for (const [original, versions] of Object.entries(VERSIONS)) {
		test.each(versions)(`${original.slice(0, 30)}… is %s`, (version) => {
			expect(same(original, version)).toBe(true);
		});
	}

	test("songs that share an artist or a word are different", () => {
		const all = [...Object.keys(VERSIONS), ...DIFFERENT];
		const wrong = all.flatMap((a, n) => all.slice(n + 1).filter((b) => same(a, b)).map((b) => [a, b]));
		expect(wrong).toEqual([]);
	});

	test("a numbered part is a song of its own", () => {
		expect(same("Band - Story (Part 1) | Band", "Band - Story (Part 2) | Band")).toBe(false);
	});

	test("MusicBrainz knows it under any title, and tells two songs of one name apart", () => {
		const lemon = { title: "Lemon", mainArtist: "米津玄師", artistId: "yonezu" };
		expect(isSameSong(song("Lemon | Label", lemon), song("レモン 歌ってみた | Singer", lemon))).toBe(true);
		expect(isSameSong(song("Lemon | Label", lemon), song("Lemon | NERD", { title: "Lemon", mainArtist: "N.E.R.D", artistId: "nerd" }))).toBe(false);
	});
});
