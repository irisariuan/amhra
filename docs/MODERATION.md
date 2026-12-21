# Moderation

A server's moderation settings sit with its other settings, in the `moderation` chunk
(`lib/serverSettingPlan.ts`), so they have the same levels (server → every server →
built-in), locks and role flags. The rules are in `lib/moderationPlan.ts` (pure, tested in
`test/moderation.test.ts`); `lib/moderation.ts` applies them.

| Setting | What it does | Default |
| --- | --- | --- |
| `queueLimit` | Songs one person may have waiting at once. A playlist is cut to fit. | 0 (none) |
| `maxSongMinutes` | Longer songs are refused by `/play`, left out of playlists and passed over by `playResource`. | 0 (none) |
| `djOnly` | Only DJs stop, change the volume, remove others' songs or skip at once. Others vote. | off |
| `voteSkipPercent` | Share of listeners whose votes skip a song. The asker's own vote counts. With DJ only on, 0 means only DJs skip. | 50 |
| `playCooldownSec` | Wait between one person's song adds. | 0 (none) |
| `musicChannels` | Commands and @mentions work only in these text channels (and their threads). Admins are not held to it. One server at a time. | all |
| `maxVolume` | Highest volume, in percent. Higher asks are turned down to it, from Discord and the dashboard. | none |
| `modLogChannel` | Text channel the log is posted in. One server at a time. | none |
| `blockAgeRestricted` | Pass over songs YouTube marks age-restricted (only known from a video's own details). | off |

**DJs** are members whose role holds the `dj` or `moderation` flag, server admins, and (on the
dashboard) web admins. DJs skip the queue limit and the wait.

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
capped volumes. Posted in `modLogChannel` too, when set.

## API

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/servers/:id/blocks` | GET | The level's blocks, plus the whole bot's (read-only) |
| `/api/servers/:id/blocks` | POST | `{ userId, until, reason }`; `until` in epoch ms or null |
| `/api/servers/:id/blocks/:blockId` | DELETE | Lift a block |
| `/api/servers/:id/modlog` | GET | `{ entries, names, kinds }`, newest first |
| `/api/servers/:id/members?q=` | GET | Up to 10 members matching a name, to pick whom to block |

The settings page view also lists the server's text channels (`guildChannels`) for the channel
settings.
