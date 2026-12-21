# Spotify and Apple Music links

Paste a Spotify or Apple Music link into `/play` (or `@Amhra play …`, or the
dashboard's add box) and Amhra finds each song on YouTube and queues it.

```
link ──► read the song list ──► search YouTube "Artist - Title" ──► pick best hit ──► queue
```

| Link | Read from | Key needed |
| --- | --- | --- |
| Spotify track / album / playlist | `open.spotify.com/embed/…` page | No |
| Spotify, with `SPOTIFY_CLIENT_ID` + `SPOTIFY_CLIENT_SECRET` in `.env` | Spotify Web API first, embed page if it refuses | Optional |
| Spotify short link (`spotify.link/…`) | followed to the real link first (https, Spotify hosts only, at most 5 redirects) | No |
| Apple Music song / album | `itunes.apple.com/lookup` | No |
| Apple Music playlist | the `music.apple.com` page | No |

- Up to 200 songs per link. Without Spotify keys, a Spotify playlist lists
  about its first 100 songs (the embed page's limit).
- The best hit is picked by length (strongest sign), title, artist or
  "Artist - Topic" channel, and words like live / cover / remix / nightcore
  that the song's own title does not have. A hit below the minimum score is no
  match, and the song is named in the "Not found on YouTube" line.
- `/play` finds the first song and starts it; the rest are found 4 at a time
  and queued in the link's order (at most 8 YouTube searches run at once
  across all links). A `/stop` while they are found stops it, even if
  someone plays something new meanwhile.
  With `next`, they go right behind the first song.
- Matches are cached for a day, listings for 10 minutes.

Code: `lib/musicLinkPlan.ts` (pure), `lib/musicLinks.ts` (fetching),
`lib/voice/musicLinkQueue.ts` (queueing). Tests: `test/musicLinks.test.ts`.
