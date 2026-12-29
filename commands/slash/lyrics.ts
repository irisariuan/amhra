import {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	EmbedBuilder,
	SlashCommandBuilder,
	StringSelectMenuBuilder,
} from "discord.js";
import type { Command, Language } from "../../lib/interaction";
import { languageText, parseLanguageToLocale } from "../../lib/language";
import {
	delayLyrics,
	lineIndexAt,
	lyricsDelayMs,
	MAX_LYRICS_DELAY_MS,
	setLyricsDelayMs,
	type LyricLine,
	type Lyrics,
} from "../../lib/lyrics";
import { findQueryLyrics, findTrackLyrics, type FoundLyrics, type LyricsSource } from "../../lib/lyricsSources";
import { choiceOf, readChoice, type LyricsPrefs } from "../../lib/lyricsChoice";
import { isAmhraUser } from "../../lib/agreement";
import { rememberLyrics, userSetting } from "../../lib/userSetting";
import { getAudioPlayer, timeFormat } from "../../lib/voice/core";
import { queueOf, queueOption, respondQueues } from "../../lib/voice/queueOption";

/** How long the buttons keep working, inside the 15 minute interaction token */
const ACTIVE_MS = 10 * 60 * 1000;
/** How often a following message checks whether the line moved */
const FOLLOW_TICK_MS = 2500;
const LINES_BEFORE = 3;
const LINES_AFTER = 8;
// Embed descriptions cap at 4096; leave room for the markup around a page
const PAGE_CHARS = 3500;

const BUTTON = {
	previous: "lyrics:previous",
	next: "lyrics:next",
	follow: "lyrics:follow",
	full: "lyrics:full",
} as const;
const SOURCE_MENU = "lyrics:source";
/**
 * Discord takes 25 options in a menu. One is kept for going back to automatic;
 * a longer list keeps the last one to turn the page
 */
const MENU_OPTIONS = 24;
const MORE = "more";
const AUTOMATIC = "automatic";

/** The sources on one page of the menu, and whether it needs a way to the others. */
export function sourcePage(sources: LyricsSource[], page: number) {
	if (sources.length <= MENU_OPTIONS) return { shown: sources, more: false };
	const size = MENU_OPTIONS - 1;
	const start = (page % Math.ceil(sources.length / size)) * size;
	return { shown: sources.slice(start, start + size), more: true };
}

function sourceName(source: LyricsSource, language: Language) {
	if (source.kind === "lrclib") return "LRCLIB";
	if (source.kind === "youtube-music") return "YouTube Music";
	const code = source.language ?? "";
	let name = code;
	try {
		name = new Intl.DisplayNames([parseLanguageToLocale(language)], { type: "language" }).of(code) ?? code;
	} catch {
		// Not a code Intl knows; shown as it is
	}
	const notes = [source.label, source.auto && languageText("lyrics_auto", language)].filter(Boolean).join(", ");
	return languageText("lyrics_captions", language, { language: notes ? `${name} (${notes})` : name });
}

function lyricText(lyrics: Lyrics) {
	return (
		lyrics.plain ??
		lyrics.synced?.map((line) => line.text).join("\n") ??
		""
	).trim();
}

/** Splits lyrics into embed-sized pages, breaking between lines. */
export function paginate(text: string, max = PAGE_CHARS): string[] {
	const pages: string[] = [];
	let page = "";
	for (const line of text.split("\n")) {
		// A single line longer than a page is cut where it must be
		for (let rest = line; ; ) {
			const piece = rest.slice(0, max);
			rest = rest.slice(max);
			if (page && page.length + 1 + piece.length > max) {
				pages.push(page);
				page = "";
			}
			page = page ? `${page}\n${piece}` : piece;
			if (!rest) break;
		}
	}
	if (page.trim()) pages.push(page);
	return pages.length ? pages : [""];
}

/** The lines around the current one, with the current one marked. */
export function syncedWindow(lines: LyricLine[], index: number): string {
	const start = Math.max(0, index - LINES_BEFORE);
	const end = Math.min(lines.length, Math.max(index, 0) + LINES_AFTER + 1);
	const shown = lines.slice(start, end).map((line, offset) => {
		const text = line.text || "♪";
		return start + offset === index ? `**▸ ${text}**` : text;
	});
	if (index < 0) shown.unshift("**▸ ♪**");
	return shown.join("\n");
}

export default {
	data: new SlashCommandBuilder()
		.setName("lyrics")
		.setDescription("Show the lyrics of the song playing, or search for some")
		.addStringOption((opt) =>
			opt
				.setName("search")
				.setDescription("Search for lyrics instead of using the song playing"),
		)
		.addIntegerOption((opt) =>
			opt
				.setName("delay")
				.setDescription(
					"Show this song's lyrics this many milliseconds later (negative for sooner), for everyone",
				)
				.setMinValue(-MAX_LYRICS_DELAY_MS)
				.setMaxValue(MAX_LYRICS_DELAY_MS),
		)
		.addIntegerOption(queueOption("The queue whose song to show, 1 if left empty")),
	async autocomplete({ interaction, client, language }) {
		return respondQueues(interaction, client, language);
	},
	async execute({ interaction, client, language }) {
		const query = interaction.options.getString("search")?.trim() || null;
		const newDelay = interaction.options.getInteger("delay");
		const player = interaction.guildId
			? getAudioPlayer(client, interaction.guildId, interaction.channel, language, {
					createPlayer: false,
					queue: queueOf(interaction),
				})
			: null;
		const track = player?.isPlaying ? player.nowPlaying : null;

		// The delay belongs to the playing video, so it needs one
		if ((!query || newDelay !== null) && !track) {
			return interaction.reply({
				content: languageText("lyrics_no_song", language),
				ephemeral: true,
			});
		}

		await interaction.deferReply();

		// Discord's language says more than the bot's four, such as French
		const own = userSetting(interaction.user.id);
		const prefs: LyricsPrefs = {
			choice: readChoice(own.lyricsChoice),
			language: own.language ? parseLanguageToLocale(own.language) : interaction.locale,
		};
		const lookup = (wanted?: string, patient = false): Promise<FoundLyrics> =>
			query
				? findQueryLyrics(query, track?.details.durationInSec, wanted, prefs)
				: findTrackLyrics(
						{
							url: track!.url,
							title: track!.details.title,
							channel: track!.channel.name,
							durationInSec: track!.details.durationInSec,
						},
						wanted,
						patient,
						prefs,
					);

		let found: FoundLyrics;
		try {
			found = await lookup();
		} catch {
			if (newDelay !== null) setLyricsDelayMs(track!.url, newDelay);
			return interaction.editReply(languageText("lyrics_failed", language));
		}
		if (newDelay !== null) setLyricsDelayMs(track!.url, newDelay, undefined, found.source ?? undefined);

		const lookedFor = query ?? track!.details.title;
		if (!found.sources.length) {
			return interaction.editReply(
				languageText(
					found.lyrics?.instrumental ? "lyrics_instrumental" : "lyrics_not_found",
					language,
					{ title: lookedFor },
				),
			);
		}

		const playCount = player?.playCounter;
		const songChanged = () => player?.playCounter !== playCount;
		const positionMs = () => player?.getCurrentSongPosition() ?? 0;

		const state = {
			following: false,
			page: 0,
			lineIndex: -2,
			menuPage: 0,
			ended: false,
		};

		/** What is shown, which changes with the source */
		const view = (now: FoundLyrics) => {
			const { lyrics, source } = now;
			const delayMs = lyricsDelayMs(track?.url, undefined, source ?? undefined);
			const synced = lyrics && delayLyrics(lyrics, delayMs).synced;
			return {
				lyrics,
				source: now.sources.find(({ id }) => id === source) ?? null,
				pages: paginate(
					(lyrics && lyricText(lyrics)) ||
						languageText(lyrics?.instrumental ? "lyrics_instrumental" : "lyrics_not_found", language, { title: lookedFor }),
				),
				synced,
				// Following only means something for the track the bot is playing
				canFollow: Boolean(synced && track && player && !query),
				delayNote:
					newDelay !== null ? languageText("lyrics_delay_set", language, { ms: delayMs }) : undefined,
			};
		};
		let shown = view(found);
		state.following = shown.canFollow;

		const render = (note?: string) => {
			const { lyrics, source, pages, synced, canFollow, delayNote } = shown;
			const embed = new EmbedBuilder()
				.setTitle((lyrics?.trackName || lookedFor).slice(0, 256))
				.setFooter({
					text: [
						note,
						delayNote,
						!state.following && pages.length > 1
							? languageText("lyrics_page", language, {
									page: state.page + 1,
									total: pages.length,
								})
							: null,
						source &&
							languageText("lyrics_source", language, {
								source: lyrics?.credit
									? `${sourceName(source, language)} (${lyrics.credit})`
									: sourceName(source, language),
							}),
					]
						.filter(Boolean)
						.join(" · "),
				});
			if (lyrics?.artistName) embed.setAuthor({ name: lyrics.artistName.slice(0, 256) });
			const thumbnail = !query ? track?.details.thumbnails.at(-1)?.url : null;
			if (thumbnail) embed.setThumbnail(thumbnail);

			if (state.following && synced) {
				const ms = positionMs();
				state.lineIndex = lineIndexAt(synced, ms);
				embed.setDescription(
					`\`${timeFormat(ms / 1000)} / ${timeFormat(track!.details.durationInSec)}\`\n\n${syncedWindow(synced, state.lineIndex)}`,
				);
			} else {
				embed.setDescription(pages[state.page] || "​");
			}

			const row = new ActionRowBuilder<ButtonBuilder>();
			if (!state.following && pages.length > 1) {
				row.addComponents(
					new ButtonBuilder()
						.setCustomId(BUTTON.previous)
						.setLabel(languageText("lyrics_previous", language))
						.setStyle(ButtonStyle.Secondary)
						.setDisabled(state.page === 0),
					new ButtonBuilder()
						.setCustomId(BUTTON.next)
						.setLabel(languageText("lyrics_next", language))
						.setStyle(ButtonStyle.Secondary)
						.setDisabled(state.page === pages.length - 1),
				);
			}
			if (canFollow && !songChanged()) {
				row.addComponents(
					state.following
						? new ButtonBuilder()
								.setCustomId(BUTTON.full)
								.setLabel(languageText("lyrics_full", language))
								.setStyle(ButtonStyle.Secondary)
						: new ButtonBuilder()
								.setCustomId(BUTTON.follow)
								.setLabel(languageText("lyrics_follow", language))
								.setStyle(ButtonStyle.Primary),
				);
			}
			const rows: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] = row.components.length ? [row] : [];
			// Another song's sources can't be looked up from here
			if ((found.sources.length > 1 || !source || prefs.choice) && (query || !songChanged())) {
				const { shown: listed, more } = sourcePage(found.sources, state.menuPage);
				const menu = new StringSelectMenuBuilder()
					.setCustomId(SOURCE_MENU)
					.setPlaceholder(languageText("lyrics_pick_source", language))
					.addOptions([
						...(prefs.choice ? [{ label: languageText("lyrics_automatic", language), value: AUTOMATIC }] : []),
						...listed.map((option) => ({
							label: sourceName(option, language).slice(0, 100),
							value: option.id.slice(0, 100),
							default: option.id === source?.id,
						})),
					]);
				if (more) menu.addOptions({ label: languageText("lyrics_more_sources", language), value: MORE });
				rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu));
			}
			return {
				content: "",
				embeds: [embed],
				components: state.ended ? [] : rows,
			};
		};

		const message = await interaction.editReply(render());
		if (!message.components.length && !shown.canFollow && !found.more) return;

		// One edit at a time: a button press and a follow tick can land together
		let editing = Promise.resolve();
		const edit = (update: () => Parameters<typeof interaction.editReply>[0]) => {
			editing = editing
				.then(() => interaction.editReply(update()))
				.then(
					() => {},
					() => {},
				);
			return editing;
		};

		const collector = message.createMessageComponentCollector({ time: ACTIVE_MS });

		// Another source may have times to follow when this one has none
		const timer =
			track && player && !query
				? setInterval(() => {
						if (!state.following || state.ended || !shown.synced) return;
						if (songChanged()) {
							collector.stop("song changed");
							return;
						}
						if (lineIndexAt(shown.synced, positionMs()) !== state.lineIndex) {
							edit(render);
						}
					}, FOLLOW_TICK_MS)
				: null;

		/** Which pick is the latest, so a slow answer to an earlier one is dropped */
		let picks = 0;
		/** Whose picks "automatic" takes back; anyone else's stay as they saved them */
		const pickers = new Set([interaction.user.id]);
		const pickSource = async (id: string, userId: string) => {
			if (id === MORE) {
				state.menuPage++;
				return edit(render);
			}
			const pick = ++picks;
			const automatic = id === AUTOMATIC;
			let failed = false;
			if (automatic) {
				prefs.choice = null;
				if (pickers.has(userId)) rememberLyrics(userId, null);
			}
			try {
				const now = await lookup(automatic ? undefined : id);
				if (pick !== picks || state.ended) return;
				// Left to itself, the answer may be that the song has no words
				if (automatic ? now.lyrics || !now.source : now.source === id && now.lyrics) {
					const source = now.sources.find((source) => source.id === id);
					if (source) {
						prefs.choice = choiceOf(source);
						pickers.add(userId);
						// Anyone may use the menu, and the pick is theirs. Nothing is
						// kept about someone who has not agreed to it
						if (isAmhraUser(userId)) rememberLyrics(userId, prefs.choice);
					}
					found = now.sources.length < found.sources.length ? { ...now, sources: found.sources } : now;
					shown = view(now);
					state.page = 0;
					state.lineIndex = -2;
					state.following = shown.canFollow && !songChanged();
				} else failed = true;
			} catch {
				failed = true;
			}
			if (pick !== picks || state.ended) return;
			return edit(() => render(failed ? languageText("lyrics_source_failed", language) : undefined));
		};

		// Sources that were slow to answer join the menu. One that comes before
		// what is shown takes its place, unless someone has used the message
		let touched = newDelay !== null;
		if (found.more) {
			lookup(undefined, true)
				.then((now) => {
					if (state.ended) return;
					const added = now.sources.length > found.sources.length;
					if (touched || !now.lyrics || songChanged()) {
						if (!added) return;
						found = { ...found, sources: now.sources };
					} else if (!added && now.source === found.source) return;
					else {
						found = now;
						shown = view(now);
						state.page = 0;
						state.lineIndex = -2;
						state.following = shown.canFollow;
					}
					return edit(render);
				})
				.catch(() => {});
		}

		collector.on("collect", async (button) => {
			const { pages, synced } = shown;
			touched = true;
			if (button.isStringSelectMenu()) {
				await button.deferUpdate().catch(() => {});
				await pickSource(button.values[0], button.user.id);
				return;
			}
			switch (button.customId) {
				case BUTTON.previous:
					state.page = Math.max(0, state.page - 1);
					break;
				case BUTTON.next:
					state.page = Math.min(pages.length - 1, state.page + 1);
					break;
				case BUTTON.follow:
					state.following = !songChanged();
					break;
				case BUTTON.full:
					state.following = false;
					// Open the page holding the line being sung
					if (synced && state.lineIndex >= 0) {
						const before = synced
							.slice(0, state.lineIndex)
							.map((l) => l.text)
							.join("\n").length;
						let seen = 0;
						state.page = pages.findIndex((p) => (seen += p.length + 1) > before);
						if (state.page < 0) state.page = 0;
					}
					break;
			}
			await button.deferUpdate().catch(() => {});
			edit(render);
		});

		collector.on("end", (_, reason) => {
			if (timer) clearInterval(timer);
			state.ended = true;
			const note =
				reason === "song changed"
					? languageText("lyrics_song_changed", language)
					: undefined;
			if (note) state.following = false;
			edit(() => render(note));
		});
	},
} as Command<SlashCommandBuilder>;
