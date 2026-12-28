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
answers `{ error }` with `blocked`, `dj-only`, `queue-limit`, `cooldown`, `unknown-member` or `command-off`,
which the dashboard shows in its own words. A dashboard reorder keeps who added each song from
the bot's own queue, never from what was sent.

`/privacy` and `/version` work for everyone, everywhere: a blocked member can still manage
their own data.

## Turning commands off (`lib/commandOffPlan.ts`)

Everyone may use every command until it is turned off: one command, or a whole group. Any one of
these is enough to keep someone from it:

| Off for | Where it is set | Can end by itself |
| --- | --- | --- |
| everyone in a server, or a role | the Commands card (`data/commandsOff.json`, `lib/commandOff.ts`) | no |
| one member | a block naming the commands (`data/memberBlocks.json`, below) | yes |
| everyone, or one person, in every server | the same two, on the "All servers" page | as above |

| Group | Commands |
| --- | --- |
| `adding` | play, mix, schedule, radio |
| `playback` | pause, resume, skip, stop, relocate, speed, volume, loop, skipnonmusic, autoskipnonmusic |
| `queue` | queue, remove, nowplaying, lyrics |
| `channel` | join, disconnect, forcereset, addbots |
| `personal` | dashboard, transcript, voicefeedback, voicelanguage |

A new command must be put in a group (a test checks it); it is then off wherever its group is.

- **Who may:** a server's administrators, and roles given the `commands` flag. They are not held
  to it themselves, so turning something off for them is refused (`exempt`). For every server, web
  admins with the `Servers` flag: that holds administrators too.
- **Where it holds:** slash and right-click commands, @mentions, voice commands, the buttons that
  do the same (the skip vote, skipping a non-music part, a schedule's warning) and the dashboard's
  player, by the command that does the same (`commandsFor` in `lib/server/songEdit.ts`), which
  answers 403 `command-off`. Accounts with the full `Admin` are not held on the dashboard's player.
- `/privacy` and `/version` cannot be turned off.
- On the dashboard, queue 2 and up belong to `/mix`: with it off they cannot be changed there, though
  `/skip queue:2` and the like still work in Discord.
- With `/schedule` off, a link to a premiere cannot be added either, where the bot would schedule it.

## Blocking a member (`lib/memberBlock.ts`)

A block keeps someone from the whole bot (every command, @mention and voice command), or, with
`commands`, from those commands and groups only. It holds in one server or in every server
(`"*"`), until a time or for good. One person has one block at a level: a new one takes the old
one's place. Stored in `data/memberBlocks.json`; a block without `commands`, as all were before,
is from the whole bot.

| | Block from some commands | Block from the whole bot |
| --- | --- | --- |
| Administrator, Moderation chunk | yes | yes |
| `commands` flag | yes | no, nor replace or lift one (`whole-bot`) |

For every server, web admins with the `Servers` flag. A server's administrators cannot be blocked
from their own server's page.

## The log (`lib/modLog.ts`)

Kept in the database's `ModLogEntry` table ([RECORDS.md](RECORDS.md)): per server, at most 500 entries, each for 30 days (the
bot's log retention). Entries: song bans added, changed or lifted; songs stopped by a ban, AI
review, a play limit, the length limit or the age filter; queue limit hits; blocks, unblocks
and blocked members turned away (at most once a minute each); commands turned off or back on; skips, vote skips, stops and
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
| `/api/servers/:id/blocks` | POST | `{ userId, until, reason, commands? }`; `until` in epoch ms or null, `commands` a list of command names and `group:<group>`, left out for the whole bot |
| `/api/servers/:id/blocks/:blockId` | DELETE | Lift a block |
| `/api/servers/:id/modlog` | GET | `{ entries, names, kinds }`, newest first |
| `/api/servers/:id/members?q=` | GET | Up to 10 members matching a name, to pick whom to block |
| `/api/servers/:id/commands` | GET | The command groups, and what is off for everyone and each role |
| `/api/servers/:id/commands` | POST | `{ target, off }`: the whole new list for one target, `{ kind: "everyone" }` or `{ kind: "role", id }`. `off` holds command names and `group:<group>`; empty turns everything back on |

The settings page view also lists the server's text channels (`guildChannels`) for the channel
settings (types `textChannel` and `textChannels`): only to those who hold the Moderation chunk,
and only the channels they can see themselves (all of them for administrators).

The log is shown only to those who hold the Moderation chunk; the block list also to those with
the `commands` flag. The `dj` flag
on its own opens none of the server's settings.
