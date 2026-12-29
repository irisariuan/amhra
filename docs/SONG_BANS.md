# Song bans and AI song review

## Bans (`lib/songBanPlan.ts`, `lib/songBan.ts`)

A ban stops a song in one server, or in every server (the `"*"` level).
It names the song by **video** (a YouTube link or id) or by **name pattern**:
case, full-width letters and extra spaces are ignored, and `*` stands for
anything (`never gonna*up`). With no `*`, the pattern only has to appear in
the title. A ban runs until a time, or for good.

- `/play` refuses a banned song (and leaves banned songs out of a playlist, including the YouTube matches of a Spotify or Apple Music link).
- `playResource` passes over a banned song when it comes up, and the sidecar
  is never armed with one.
- Adding a ban stops it where it is playing now.

Stored in `data/songBans.json`. Who may change them: anyone holding the server's
`bans` flag or its Playback chunk (server admins hold both); for every server, web admins
with the Servers flag.

API: `GET/POST /api/servers/:id/bans`, `POST/DELETE /api/servers/:id/bans/:banId` (POST edits)
(`:id` is a server id or `global`). Add and edit take `{ kind, value, until, reason }`,
`until` in epoch ms or null.

## AI review (`lib/aiReviewPlan.ts`, `lib/aiReview.ts`)

The bot's own model (`VOICE_INTENT_MODEL_URL`) checks each song's title and
channel against written rules. Two switches, both needed:

1. A web admin with the `AiReview` flag allows it for a server, or for every server.
2. The server's admins (or roles given Playback) switch it on.

Rules: the every-server ones (set by `AiReview` admins), then the server's own.

It is lazy: nothing waits on the model. A song is reviewed as it starts, and the
next songs in each queue, then the radio's picks, ahead of time: as many in all as the server sets (`ahead`, 0 to 20,
1 unless set), one at a time, again whenever the queue or these settings change. A song that
breaks a rule is skipped, before it is heard if it was reviewed ahead, and the channel
is told. Verdicts are cached by song + exact ruleset + model, in
`data/aiReviewCache.json` (30 days, newest 5000). No model or no answer lets the song
through and caches nothing.

API: `GET/POST /api/servers/:id/ai-review` (`{ allowed?, enabled?, ahead?, rules? }`),
`POST /api/servers/:id/ai-review/test` (`{ title, channel? }`, not cached; once every
3 s per account, else 429 `too-soon`).

**Overrides.** An admin can set one song (by video) to *always allow* or *always block*,
whatever the AI says. The model is not asked about it, and the choice outlives changed
rules, a new model and the cache. Who wins, first match first:

1. the song is always blocked in every server
2. this server's own choice
3. the song is always allowed in every server
4. the AI

They apply only where review is switched on, and need the same rights as the rules.
Song bans, play limits and the length and age limits still stop a song that is always allowed.
Blocking a song stops it where it is playing now. Kept in `data/aiReview.json`, at most 500 a level.

API: `POST /api/servers/:id/ai-review/overrides` (`{ video, allow }`, a link or video id),
`DELETE /api/servers/:id/ai-review/overrides/:videoId`. The `ai-review` answer carries
`overrides`, `globalOverrides` and `recent`: the AI's last 30 answers there, from memory,
plus refused songs from the moderation log. `recent` is empty for
those who may not open that log.

AI review (and topic limits below) also gets the song's lyrics when they can be found
within 5 s (LRCLIB, else YouTube Music, else uploaded subtitles), marked to the model as a reference only that may be wrong.
They are only looked up when the model is about to be asked.

## Play limits (`lib/playLimitPlan.ts`, `lib/playLimit.ts`)

"At most N plays every period", for one server or for all servers. A limit counts:

- a **video**, a **name** pattern (as bans match), or a **topic** ("christmas songs"),
  which the AI model judges per song, cached like review verdicts. Until a song is
  judged it plays, and it is counted (or skipped, if already over) once the answer comes.
  Topic limits on a server need AI review allowed there; all-servers topic limits
  need the `AiReview` flag to set.
- **in** each voice channel, the whole server, or (all-servers limits only) every
  server together.

Checked in `playResource` (a seek or the rest of a cut-in is not a new play), and the
sidecar is not armed with a track over a limit. Plays are kept in
`data/playLimitLog.json`; limits in `data/playLimits.json`.

API: `GET/POST /api/servers/:id/limits`, `POST/DELETE /api/servers/:id/limits/:limitId`
(POST edits). Body: `{ kind, value, max, periodMs, countIn, reason? }`.
