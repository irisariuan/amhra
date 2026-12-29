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
| `lib/movingCover.ts`, `lib/movingCoverPlan.ts` | the album's moving cover on Apple Music |
| `lib/songTitle.ts` | reading a song and artist out of a YouTube title |
| `lib/voice/radioPlan.ts` | what the radio does with it (`SongFacts`) |

- **A match has to be sure.** Title and artist must both agree, and the length too where a title agrees
  only in part. Otherwise everything works from the title and channel, as without MusicBrainz.
- **Covers, live takes and remixes** use the original's names for lyrics and to tell repeats, but the
  player shows the video's own title. The radio ranks covers lower, unless a third or more of what the
  listeners choose are covers.
- **One request a second, on average,** is what MusicBrainz allows from one address. After a quiet time up
  to ten go out within a second, then one a second again. Requests wait in one line, the playing song and
  lyrics first. Lyrics wait at most 2.5 s for the names. The radio never waits: what it does not know
  yet is looked up for its next picks.
- **Refused requests** (503) are sent again. MusicBrainz says which kind it is in
  `x-ratelimit-zone`:
  - `global`, or nothing: it is busy with everyone. The line waits as long as it asks, usually a second,
    and goes on at the same pace. Up to ten tries in all.
  - anything else: we ask too fast. The line waits longer each time in a row, with no bursts for ten minutes.
    Up to three tries, and the log names the zone.
- **New songs:** for the two most liked artists, what they first released in the last 180 days. With none
  listed, a YouTube search for the artist's new songs, as before.
- **Kept:** songs and genres 90 days, "not found" 7 days, new releases a day. By video, with nothing
  about who played it. Deleting `data/songInfo.json` while the bot is off only means asking again.
- **Sent:** song and artist names. Covers come from the Cover Art Archive through the dashboard's
  server, so it does not see who is looking.
- After a failed request MusicBrainz is left alone for 5 seconds, then a minute, then ten.

## Moving covers

For some albums Apple Music has a cover that moves, a silent video of about 20 seconds. Its public pages
have the address, without a key: the bot searches by artist and album, takes only an album of the same
name by the same artist, and keeps the answer like a cover. The dashboard fetches the video through its own server
and fills the player with it. This reads a web page, not an official interface, so it can stop working
when Apple changes the page; songs then have their normal cover. Up to six editions
of the album are looked at, for `otherMovingCovers` and `otherCovers`: those that look different, told by the
colours Apple gives with each. On the dashboard a click on the cover goes to the next one. `MOVING_COVERS=0` in `.env` turns it off.

While someone has the player open, the song after the playing one is looked up too (`nextSongInfo` in the
player's data), so that the dashboard has its covers ready when it starts.

Around a normal cover, the dashboard shows a glow that moves with the bass, middle and high sounds of the
song. `amhra-sidecar --levels` works those out from the cached file (`lib/voice/songLevels.ts`), so a song
that is still downloading, or streamed without being cached, has a calm glow.

MusicBrainz is free for non-commercial use. `MUSICBRAINZ=0` in `.env` turns it all off, for example if
you charge for your bot.
