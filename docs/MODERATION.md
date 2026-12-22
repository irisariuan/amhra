# Moderation

A server's moderation settings sit with its other settings, in the `moderation` chunk
(`lib/serverSettingPlan.ts`), so they have the same levels (server → every server →
built-in), locks and role flags. The rules are in `lib/moderationPlan.ts` (pure, tested in
`test/moderation.test.ts`); `lib/moderation.ts` applies them.

| Setting | What it does | Default |
| --- | --- | --- |
| `queueLimit` | Songs one person may have waiting at once. A playlist (YouTube, Spotify or Apple Music) is cut to fit. | 0 (none) |
| `maxSongMinutes` | Longer songs are refused by `/play`, left out of playlists (a Spotify or Apple Music song is skipped before it is searched when its own length is too long) and passed over by `playResource`. | 0 (none) |
| `djOnly` | Only DJs stop, disconnect, change the volume, reorder the queue, remove others' songs, change mix tracks, schedule songs or skip at once. Others vote. | off |
| `voteSkipPercent` | Share of listeners whose votes skip a song. The asker's own vote counts, but with others listening at least two votes are needed. With DJ only on, 0 means only DJs skip. | 50 |
| `playCooldownSec` | Wait between one person's song adds. | 0 (none) |
| `musicChannels` | Commands and @mentions work only in these text channels (and their threads). Admins are not held to it. One server at a time. | all |
| `maxVolume` | Highest volume, in percent. Higher asks are turned down to it, from Discord and the dashboard. | none |
| `modLogChannel` | Text channel the log is posted in. One server at a time. | none |
| `blockAgeRestricted` | Pass over songs YouTube marks age-restricted (only known from a video's own details). | off |

**DJs** are members whose role holds the `dj` or `moderation` flag, server admins, and (on the
dashboard) web admins. DJs skip the queue limit and the wait, and may open the player of any
voice channel in the server on the dashboard ([ACCOUNTS.md](ACCOUNTS.md)).

With DJ only on, others cannot `/disconnect`, change `/mix` tracks (`/mix remove` of a song of
their own aside), or reorder the queue from the dashboard. Nor can they schedule a song, with
`/schedule add` or from the dashboard, since it cuts in on what plays. That includes adding a
premiere that has not started yet, where the bot would schedule it. `/mix add` is held to the
queue limit and the wait as `/play` is. The wait starts when a `/play` is accepted, before the
search, and is taken back when nothing gets added, so several `/play`s sent at once cannot all
get through.

**Dashboard links.** A `/dashboard` link is held to the rules of the member who made it:
`lib/dashboardLinkOwner.ts` notes their Discord id against the link's account (in
`data/dashboardLinks.json`, until the link expires), so a block cuts the link off at once, and
the queue limit, the wait and DJ only apply. A link whose maker is not known (made before this
was kept) may not add songs while the queue limit or the wait is set. A refused player action
answers `{ error }` with `blocked`, `dj-only`, `queue-limit`, `cooldown` or `unknown-member`,
which the dashboard shows in its own words. A dashboard reorder keeps who added each song from
the bot's own queue, never from what was sent.

`/privacy` and `/version` work for everyone, everywhere: a blocked member can still manage
their own data.

## Blocking a member (`lib/memberBlock.ts`)

A block keeps someone from every command, @mention and voice command, in one server or on the
whole bot (`"*"`), until a time or for good. Stored in `data/memberBlocks.json`. Blocking takes
the Moderation chunk; for every server, web admins with the Servers flag. A server's
administrators cannot be blocked from their own server's page.

## The log (`lib/modLog.ts`)

Kept per server in `data/modLog/<guild id>.json`: at most 500 entries, each for 30 days (the
bot's log retention). Entries: song bans added, changed or lifted; songs stopped by a ban, AI
review, a play limit, the length limit or the age filter; queue limit hits; blocks, unblocks
and blocked members turned away (at most once a minute each); skips, vote skips, stops and
capped volumes. Posted in `modLogChannel` too, when set. Words in an entry (when a block ends,
which ban stopped a song, a dashboard account with no name) are kept as data and put in the
reader's language when shown. A member's entries are in their `/privacy export`, and
`/privacy forget everything` and `/privacy delete-account` delete them.

A channel chosen in `musicChannels` and since deleted is left out; with none left, commands work
everywhere.

## API

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/servers/:id/blocks` | GET | The level's blocks, plus the whole bot's (read-only) |
| `/api/servers/:id/blocks` | POST | `{ userId, until, reason }`; `until` in epoch ms or null |
| `/api/servers/:id/blocks/:blockId` | DELETE | Lift a block |
| `/api/servers/:id/modlog` | GET | `{ entries, names, kinds }`, newest first |
| `/api/servers/:id/members?q=` | GET | Up to 10 members matching a name, to pick whom to block |

The settings page view also lists the server's text channels (`guildChannels`) for the channel
settings (types `textChannel` and `textChannels`): only to those who hold the Moderation chunk,
and only the channels they can see themselves (all of them for administrators).

The block list and the log are shown only to those who hold the Moderation chunk. The `dj` flag
on its own opens none of the server's settings.
