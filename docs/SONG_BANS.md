# Song bans and AI song review

## Bans (`lib/songBanPlan.ts`, `lib/songBan.ts`)

A ban stops a song in one server, or in every server (the `"*"` level).
It names the song by **video** (a YouTube link or id) or by **name pattern**:
case, full-width letters and extra spaces are ignored, and `*` stands for
anything (`never gonna*up`). With no `*`, the pattern only has to appear in
the title. A ban runs until a time, or for good.

- `/play` refuses a banned song (and leaves banned songs out of a playlist).
- `playResource` passes over a banned song when it comes up, and the sidecar
  is never armed with one.
- Adding a ban stops it where it is playing now.

Stored in `data/songBans.json`. Who may change them: anyone holding the server's
Playback chunk (server admins, roles given Playback); for every server, web admins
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

It is lazy: nothing waits on the model. A song is reviewed as it starts (and the
next queued song ahead of time); if it breaks a rule it is skipped and the channel
is told. Verdicts are cached by song + exact ruleset + model, in
`data/aiReviewCache.json` (30 days, newest 5000). No model or no answer lets the song
through and caches nothing.

API: `GET/POST /api/servers/:id/ai-review` (`{ allowed?, enabled?, rules? }`),
`POST /api/servers/:id/ai-review/test` (`{ title, channel? }`, not cached).
