import type { LyricsSource } from "./lyricsSources";

/**
 * Whose lyrics to show first, for one person: what they picked last time, then
 * subtitles a person made in their language, then the usual order
 * (lyricsSources.ts `defaultSource`).
 *
 * A pick is kept by what it is and not by its id, since the next song has
 * other subtitles: "Japanese subtitles" stays what they want.
 */
export interface LyricsChoice {
	kind: LyricsSource["kind"];
	/** The rest is for subtitles */
	language?: string;
	auto?: boolean;
	/** What the uploader called them, to tell "Romaji" from plain Japanese */
	label?: string;
}

export interface LyricsPrefs {
	choice?: LyricsChoice | null;
	/** Their language, such as `zh-TW` */
	language?: string | null;
}

const KINDS: LyricsSource["kind"][] = ["lrclib", "youtube-music", "captions"];

export function choiceOf(source: LyricsSource): LyricsChoice {
	if (source.kind !== "captions") return { kind: source.kind };
	return {
		kind: "captions",
		language: source.language,
		...(source.auto && { auto: true }),
		...(source.label && { label: source.label.slice(0, 100) }),
	};
}

/** A saved choice, or null when the file holds something else. */
export function readChoice(value: unknown): LyricsChoice | null {
	const choice = value as LyricsChoice | null | undefined;
	if (!choice || !KINDS.includes(choice.kind)) return null;
	return choice.kind !== "captions" || typeof choice.language === "string" ? choice : null;
}

/**
 * How well a language is what someone wants: 0 when it is another. Chinese
 * written their way counts before the other, and Brazilian before European.
 */
export function languageFit(want: string, have: string): number {
	try {
		const a = new Intl.Locale(want).maximize();
		const b = new Intl.Locale(have).maximize();
		if (a.language !== b.language) return 0;
		return 1 + (a.script === b.script ? 2 : 0) + (a.region === b.region ? 1 : 0);
	} catch {
		return 0;
	}
}

function bestCaptions(sources: LyricsSource[], language: string, auto: boolean, label?: string): LyricsSource | null {
	let best: { source: LyricsSource; score: number } | null = null;
	for (const source of sources) {
		if (source.kind !== "captions" || Boolean(source.auto) !== auto || !source.language) continue;
		const fit = languageFit(language, source.language);
		if (!fit) continue;
		const score = fit * 2 + ((source.label ?? undefined) === label ? 1 : 0);
		if (score > (best?.score ?? 0)) best = { source, score };
	}
	return best?.source ?? null;
}

/** The sources to show before the usual ones, best first. */
export function preferredSources(sources: LyricsSource[], { choice, language }: LyricsPrefs): string[] {
	const picked = !choice
		? null
		: choice.kind === "captions"
			? bestCaptions(sources, choice.language ?? "", Boolean(choice.auto), choice.label)
			: sources.find((source) => source.kind === choice.kind);
	const theirs = language ? bestCaptions(sources, language, false) : null;
	return [...new Set([picked, theirs].flatMap((source) => (source ? [source.id] : [])))];
}
