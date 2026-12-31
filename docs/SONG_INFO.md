# Song info from MusicBrainz

A YouTube title such as `米津玄師 MV「Lemon」` is matched to its song in
[MusicBrainz](https://musicbrainz.org), a free music database that needs no key.

```
YouTube title + channel + length ──► search ──► pick the sure match ──► data/songInfo.json
                                                                          ├─ lyrics: search by the real names first
                                                                          ├─ radio: real artist, genres, new songs, no repeats
                                                                          └─ dashboard: title, artist, album, year, genres, cover
```

| File | What |
| --- | --- |
| `lib/songInfoPlan.ts` | what to ask, reading answers, picking the match (pure) |
| `lib/songInfo.ts` | what is asked, and what is kept |
| `lib/scheduledFetch.ts` | the line of requests and its limits, for any service |
| `lib/movingCover.ts`, `lib/movingCoverPlan.ts` | the album's moving cover and the artist's logo on Apple Music |
| `lib/logoFont.ts`, `lib/logoFontPlan.ts` | the font that goes with a logo, chosen by the model; the prompt is in the second |
| `lib/addedFonts.ts`, `lib/addedFontPlan.ts` | fonts that an admin adds from Google Fonts or Fontsource |
| `lib/looks.ts`, `lib/server/lookRoutes.ts` | fonts and colours an admin set by hand, and the API for the dashboard's editor |
| `lib/songLinks.ts`, `lib/songLinkPlan.ts`, `lib/server/songLinkRoutes.ts` | songs people link and report by hand, which one is recommended, and the API for it |
| `lib/songTitle.ts` | reading a song and artist out of a YouTube title |
| `lib/voice/radioPlan.ts` | what the radio does with it (`SongFacts`) |
| `lib/voice/sameSong.ts` | whether two videos are versions of one song |

- **Titles are the uploader's own**, from YouTube's oEmbed: YouTube's player may give another. It calls
  the music video `back number - 水平線` "Suiheisen (Live at NISSAN STADIUM, 2026)" as YouTube Music does, or
  translates it ("back number-Suiheisen").
- **Names in the original language.** Many labels give a song only a name in Latin letters or English on YouTube
  ("Kimino Koibitoni Nattara"), while MusicBrainz has 君の恋人になったら. When the title finds nothing, YouTube Music is asked
  what it calls the video in Japanese, Korean and Traditional Chinese (`musicNames` in `lib/youtubeLyrics.ts`), and
  MusicBrainz once more with those names. "Wrong song?" starts its search with them too, but only
  where none of them is the title itself: "Bohemian Rhapsody" is not a translation because Japanese has a name for it. When YouTube does not answer,
  the song is tried again after an hour.
- **A match has to be sure.** Title and artist must both agree, and the length too where a title agrees
  only in part. Otherwise everything works from the title and channel, as without MusicBrainz.
- **Covers, live takes and remixes** use the original's names for lyrics and to tell repeats, but the
  player shows the video's own title. A live take or remix that MusicBrainz has itself, by that very
  title, is shown with its own names, album and the artist's logo. The radio ranks covers lower, unless a third or more of what the
  listeners choose are covers.
- **The radio never picks another version** (live, cover, remix, lyric video, sped up, …) of a song that is
  playing, queued or was heard lately. `lib/voice/sameSong.ts` tells by MusicBrainz where it knows both videos, else by
  the song's name and artist in both titles. A version that someone queues plays as always. Its picks come from
  YouTube's own mix of each liked song, as a search for a song's name finds little but its other versions.
- **One request a second, on average,** is what MusicBrainz allows from one address. After a quiet time up
  to ten go out within a second, then one a second again. Requests wait in one line, the playing song and
  lyrics first. Lyrics wait at most 2.5 s for the names. The radio never waits: what it does not know
  yet is looked up for its next picks.
- **Refused requests** (503) are sent again. MusicBrainz says which kind it is in
  `x-ratelimit-zone`:
  - `global`, `search`, or nothing: it is busy with everyone. The line waits as long as it asks, usually a second,
    and goes on at the same pace. Up to ten tries in all.
  - anything else: we ask too fast. The line waits longer each time in a row, with no bursts for ten minutes.
    Up to three tries, and the log names the zone.
- **New songs:** for the two most liked artists, what they first released in the last 180 days. With none
  listed, a YouTube search for the artist's new songs, as before.
- **Kept:** songs and genres 90 days, "not found" 7 days, new releases a day. By video, with nothing
  about who played it. Deleting `data/songInfo.json` while the bot is off only means asking again.
- **Sent:** song and artist names, and what someone types to look for a song. Covers come from the Cover Art Archive through the dashboard's
  server, so it does not see who is looking.
- After a failed request MusicBrainz is left alone for 5 seconds, then a minute, then ten.

## Links by hand

A match can be wrong or missing. On the dashboard, "Wrong song?" under the playing song opens what the video is
linked to, where a person can report it, pick another one or search MusicBrainz:

```
an admin's, for everyone  ──►  else one's own  ──►  else the most popular  ──►  else the automatic match
```

- **Most popular:** each pick counts for its song and each report against it. The automatic match starts at zero and
  wins a tie; any other song needs more picks than reports. When none is left, the video's own title is shown.
- **What follows it:** names, album, covers, logo and font. The most popular one also counts for lyrics and the radio.
- **For everyone:** web admins with the `globalSettings` flag set it, to a song or to none, there or under Server
  settings, "All servers", where all videos with links and reports are listed.
- **Searching:** first the artist, whose other names only that search knows ("Yonezu" for 米津玄師), then the song. The
  address of a song's page on MusicBrainz works too. Of recordings that look the same, one is shown.
- **Kept** (`data/songLinks.json`, `SavedSetting` in the database): by video, with the Discord user id of who said it.
  Others only see how many. `/privacy` exports it, and deletes it with "Everything" or the account.

## Moving covers

For some albums Apple Music has a cover that moves, a silent video of about 20 seconds. Its public pages
have the address, without a key: the bot searches by artist and album, takes only an album of the same
name by the same artist, and keeps the answer like a cover. The dashboard fetches the video through its own server
and fills the player with it. This reads a web page, not an official interface, so it can stop working
when Apple changes the page; songs then have their normal cover. Up to six editions
of the album are looked at, for `otherMovingCovers` and `otherCovers`: those that look different, told by the
colours Apple gives with each. Many songs came out as a single with a moving cover of its own, on an album that has none: then the
artist's own releases named after the song are looked at, kept by song. On the dashboard a click on the cover goes to the next one. `MOVING_COVERS=0` in `.env` turns it off.

## Artist logos

Some artists have their name on Apple Music as a picture, drawn their way. The album's page links to its
artist, so the logo is read from exactly that artist's page, never from one that only has the same name. Sent are the
names, as for the covers, and the ids Apple gave for them. The answer is kept by artist: a logo for 90 days, "has
none" for 7. A song by two artists together shows no logo, as one would leave out the other; a guest ("feat.") is fine.
`MOVING_COVERS=0` turns this off too.

With a Gemma 4 model for voice commands (`VOICE_RECOGNISER` "gemma-4-…", or a Gemma 4 `VOICE_INTENT_MODEL` in
`llama-server`), the bot shows it each logo once and asks which kind of font
suits the artist's song titles (`FONTS`; the dashboard has a variable font for each). Small models misjudge how thick and slanted
letters are, so weight, slant and letter spacing are measured on the logo, and so is whether it has serifs, which they do not see. All of it goes into `artistLogo.font`. The answer is kept with the artist, so all their songs share it. It is only asked for while somebody has the player open on a song with a moving cover, the only place it shows. Nobody waits for this: it stops as soon as someone says the wake word or the model is needed for a
command, and is tried again half a minute later, or ten minutes after a failure. A logo that cannot be read, or gets no usable answer, is not asked about again. Other models read text only, so the font is then
the usual one.

## Fonts and colours by hand

A web admin with the `globalSettings` flag can change how the player looks, for everyone, on the dashboard under Server settings, "All servers". Any artist can be
picked there of whom a song was looked up:

```
an artist's title font:  set by hand  ──►  else chosen by the model  ──►  else the usual one
an album's colour:       set by hand  ──►  else taken from the cover
```

What was set by hand (`data/looks.json`) stays whatever the model would choose, needs no model, and counts for artists
without a logo too. "Choose again" takes it back for one artist, and the model looks at the logo the next time it shows. For
all artists at once, it leaves alone what was set by hand.

An admin can also add fonts while the bot runs, up to 24. The list is Fontsource's, which has all of Google Fonts; how
Google describes each comes from Google's own tags. The files come once from Fontsource's packages on npm, are checked
against npm's checksum and kept in `data/fonts/`. Browsers get them from here, so neither Google nor Fontsource
sees who looks at the player. From then on the model picks from them too, by their name and a short description, which the admin
can change. Lost files are fetched again. When a font is removed, artists that had it are left to the model again. The more fonts, the longer the model
takes and the worse a small one picks.

While someone has the player open, the song after the playing one is looked up too (`nextSongInfo` in the
player's data), so that the dashboard has its covers ready when it starts.

Around a normal cover, the dashboard shows a glow that moves with the bass, middle and high sounds of the
song. `amhra-sidecar --levels` works those out from the cached file (`lib/voice/songLevels.ts`), so a song
that is still downloading, or streamed without being cached, has a calm glow.

MusicBrainz is free for non-commercial use. `MUSICBRAINZ=0` in `.env` turns it all off, for example if
you charge for your bot.
