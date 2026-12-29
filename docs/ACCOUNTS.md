# Amhra Account System

Two account types share one `Account` table, distinguished by `type`:

| Type        | Created by                        | Auth credential                        | Scope                    |
| ----------- | --------------------------------- | -------------------------------------- | ------------------------ |
| `anonymous` | Discord `/dashboard` command      | one-time token in the dashboard link   | its `guildScope`, 6h TTL |
| `web`       | dashboard passkey registration    | WebAuthn passkey → server session      | Discord-linked guilds; all guilds if admin |

Permissions are a bitfield on the account: `User = 1`, `Admin = 2`, `HasSettings = 4`.
The old shared admin password is gone — admin is now a per-account flag, granted with
`bun tools/grantAdmin.ts <accountId>`.

## Who may change what

Three kinds of people, from the most power to the least:

| Who | How they are known | What they may change |
| --- | --- | --- |
| **Web admin** | flags on the dashboard account | the bot itself, and every server's settings, joined or not |
| **Server admin** | Discord's Administrator permission in the server (the owner included) | their server's settings, and which roles hold which flags |
| **Role with flags** | a role the server admin gave flags to | the chunks of settings its flags name |
| Everyone else | — | their own choices, as before |

### Web admin flags

`Admin` (2) is the whole of web admin. It is also split into pieces, for someone trusted
with part of the bot; `Admin` holds all of them, so accounts from before the pieces existed
keep exactly what they had and nothing is migrated.

| Flag | Bit | Opens |
| --- | --- | --- |
| `GlobalSettings` | 8 | `/api/admin/settings` (the bot's `setting.json`) |
| `Servers` | 16 | every server's settings, the every-server level, and locks |
| `Logs` | 32 | `/api/log`, searchable a part at a time (`?limit=…`, lib/server/logQuery.ts) |
| `Operate` | 64 | `/api/action`, `/api/admin/maintenance`, `/api/admin/pipeline`, `/api/admin/helpers` (helper bots), `/api/admin/proxies` (proxies for YouTube downloads) |
| `ManageAdmins` | 128 | `/api/admin/accounts`: give and take these flags on other accounts |
| `BotProfile` | 256 | `/api/admin/botProfile`: the main bot's and helpers' status, activity, name, avatar, banner and description |
| `AiReview` | 512 | `/api/servers/:id/ai-review`: let a server (or every server) use AI song review, and set the every-server review rules |
| `Tickets` | 1024 | `/api/admin/tickets`: read and answer everyone's help tickets |

Any one of them opens `/api/admin/status`. `GET /api/admin/accounts` lists web accounts with
their flags; `POST /api/admin/accounts/:id/flags` with `{ "flags": ["logs", "operate"] }` sets
them (all eight are stored as `Admin`). Nobody changes their own flags, so whoever manages
admins stays one. `tools/grantAdmin.ts` still makes the first admin.

Opening the player of a server you are not a member of (`accountCanAccessGuild` in
`lib/server/auth.ts`) still needs the full `Admin`, that is all
eight flags. A web admin with only some of them, `Servers` included, sees the players of the
servers their linked Discord account is in, like any other member.

### Which player someone may open

A server has one player per bot in voice: the main bot's and each helper's. The dashboard's
Player and Tracks pages open the one in the voice channel the person is in
(`lib/server/playerAccess.ts`, rules in `playerPlan.ts`):

| Who | May open |
| --- | --- |
| A member of the server | the player in their voice channel |
| A DJ (the `dj` or `moderation` flag), a role with the `players` flag, a server admin | every player in the server, except in voice channels Discord hides from them |
| A web admin with all eight flags | every player everywhere |

A `/dashboard` link follows the member it was made for. If that is not known (a link made before
it was noted), it opens the main bot's player only.

A player's id is its server's id, with `.<helper id>` after it for a helper's. Paths and stream
topics take the id; `/api/song/edit` and `/api/schedule/*` take `guildId`, and `helperId` for a
helper's. Anyone else is answered 403 `{ "error": "other-channel" }`.
Roles are asked of Discord afresh, at most once a minute per person. A player's data also names
the other bots playing in the server (`helpers`), but only in channels that both @everyone and this person can view.

### Who may send a bot to a voice channel

The dashboard can bring a bot into voice (`lib/server/joinRoutes.ts`, `lib/voice/bringBot.ts`), as
`/join` does: the main bot, or a helper when the main bot is in another channel.

| Who | Where |
| --- | --- |
| A member of the server | the voice channel they are in |
| A DJ, a role with the `players` flag | also any voice channel Discord lets them join |
| A server admin, a web admin with all eight flags | any voice channel |
| A `/dashboard` link, whoever made it | only the voice channel its maker is in, as it works without signing in |

`GET /api/joinable` lists the channels without a bot that the account may send one to.
`POST /api/join` takes `{ guildId, channelId }` and answers `{ id }`, the player's id. Otherwise it
answers `{ error }`: 403 `other-channel` (not theirs to send a bot to), `blocked` or `command-off` (`/join` is turned off for them), 404 `no-channel`
(not there, or hidden from them), 409 `no-access` (the bot may not join it) or `busy` (no bot is free),
502 `failed`. Unlike `/join`, it leaves the main bot in another channel also while a `/mix` queue
plays there or a song is scheduled.

### Server settings

What a server can set for itself comes in five chunks (`lib/serverSettingPlan.ts`):

| Chunk | Settings |
| --- | --- |
| `voice` | voice commands, auto-join, leave when idle, leave when alone |
| `chat` | @mention commands, language |
| `playback` | volume modifier, normalize volume, crossfade, skip fade, schedule premieres |
| `starting` | loop, auto-skip non-music, radio: what a session starts with |
| `moderation` | queue limit, longest song, DJ only, vote-skip share, wait between songs, music channels, volume cap, log channel, age-restricted filter (see [MODERATION.md](MODERATION.md)) |

Each can be set at two levels, and the most specific wins:

```
server's own value  →  value for every server  →  setting.json / built-in
```

A member's own command (`/loop`, `/radio`, the player's fades) changes the running session
on top of that. A web admin can **lock** a setting, for every server or for one. A lock for
every server makes all of them run the every-server value; either lock stops everyone below
a web admin from changing it, members' commands included.

A server admin gives roles flags: one per chunk, plus `dj` (skip, stop and set the volume
where the server keeps those to DJs, and open every player), `players` (only open every
player), `commands` (turn commands off for others, see [MODERATION.md](MODERATION.md)), `bans` (ban
songs and lift song bans, see [SONG_BANS.md](SONG_BANS.md)) and `roles`, which lets the role change the role table
itself. This is done on the dashboard's Server settings page; there are no
Discord commands for server settings.

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/servers` | GET | Servers the account may change settings in. A web admin gets every joined server, and any server id with saved settings |
| `/api/servers/:id/settings` | GET | The settings page for one server: each setting's value here, the value it inherits, whether it is locked and whether the caller may change it; the role table and the server's roles |
| `/api/servers/:id/settings` | POST | `{ values?, $unset?, roles?, rolePatch?, locked? }`. `$unset` hands a setting back to the level above. `roles` and `locked` replace the whole table or list. `rolePatch` changes only the roles it names (an empty list takes a role out); send it or `roles`, not both |

`:id` is a Discord server id, or `global` for the every-server level (web admins only). A
web admin can save settings for a server the bot has not joined; they apply when it does.

Everything is kept in the database and in `data/guildSetting.json` ([RECORDS.md](RECORDS.md)), in the shape it always had
(`{ serverId: { voiceCommands, autoJoin, … } }`), with the every-server level under `"*"`.
Files from before are read as they are.

## Security properties

- **Passkeys (WebAuthn):** public-key credentials only; no passwords stored. Uses
  `@simplewebauthn/server`. Registration/authentication challenges are single-use, stored
  server-side, and expire in 5 minutes.
- **Sessions:** the raw session token is returned once and never stored — only its SHA-256
  hash is persisted, so a DB leak cannot be replayed. 30-day sliding expiry. The token lives
  in an httpOnly, SameSite cookie set by the dashboard; the browser never sees it in JS and
  only ever talks to the dashboard origin (the dashboard proxies to the bot).
- **Anonymous tokens** are likewise stored only as SHA-256 hashes with a hard expiry, and are
  scoped to the guild(s) they were minted for.
- Expired sessions, challenges, and anonymous accounts are garbage-collected every 30 minutes.

## Authorization header schemes (dashboard proxy → bot)

- `Session <token>` — web account session
- `Anon <token>` — anonymous account

## Endpoints (bot server)

### Auth
| Endpoint | Method | Auth | Purpose |
| --- | --- | --- | --- |
| `/api/auth/passkey/register/begin` | POST | — | Start passkey registration → `{ challengeId, options }` |
| `/api/auth/passkey/register/finish` | POST | — | Finish registration → `{ token }` (session) |
| `/api/auth/passkey/login/begin` | POST | — | Start passkey login → `{ challengeId, options }` |
| `/api/auth/passkey/login/finish` | POST | — | Finish login → `{ token }` (session) |
| `/api/auth/passkey/add/begin` | POST | Session | Add another passkey to the current account |
| `/api/auth/passkey/add/finish` | POST | Session | Finish adding a passkey |
| `/api/auth/session` | GET | Session/Anon | Current account (`me`) |
| `/api/auth/logout` | POST | Session | Revoke the current session |
| `/api/auth/discord/callback` | POST | optional Session | Log in via Discord, or link Discord to the current account → `{ token, account }` |
| `/api/auth/discord/unlink` | POST | Session | Unlink Discord from the current account |

### Player & data (auth via Session or Anon)
`/api/players`, `/api/joinable`, `/api/join`, `/api/song/get/:playerId`, `/api/song/edit`, `/api/live`, `/api/search`, `/api/getVideoDetail`,
`/api/getPlaylistDetail`, `/api/suggestions/:playerId`, `/api/lyrics/:playerId`, `/api/lyrics/:playerId/source`, `/api/playingGuildIds` (older dashboards), `/api/setting` (GET/POST).

`/api/setting` reads and writes the signed-in person's own settings in `data/userSetting.json`,
under their linked Discord id: the same store `/transcript`, `/voicefeedback` and
`/voicelanguage` write, so a change in either place shows in the other. GET returns `values`,
`chosen` (the keys they set; the rest are defaults) and `defaults`; POST takes any of the keys,
with `null` or `$unset: [...]` for "back to the default". Without a linked Discord account
GET shows the defaults with `linked: false` and POST answers 409. The old `AccountSetting`
table is read once per person and its non-default values copied in (lib/personalSettings.ts).

`/api/getPlaylistDetail` takes `{ url }` (a YouTube playlist link, including a
`watch?v=…&list=…` one) and returns `{ url, title, videos[] }` so the dashboard can
show a playlist before queueing it. To queue it, POST `/api/song/edit` with
`{ action: "addPlaylist", guildId, detail: { url, next?, force? } }` — every video is
added, and playback starts if the guild was idle.
Web admin only (`Session`, by flag, see above): `/api/log`, `/api/action`, `/api/admin/settings` (GET/POST), `/api/guildIds/all`.

`/api/admin/settings` exposes and updates the non-secret global `data/setting.json` configuration. Bot, OAuth, and API tokens remain server-only and are preserved when other settings are updated.

A key missing from `setting.json` means the setting is unset and uses its default, which `/api/admin/settings/schema` gives as `default` where one is known. POST merges the keys it is sent; to return a setting to its default, list it in `$unset` (`{ "$unset": ["AUTO_LEAVE"] }`). Required keys cannot be unset.

Guild access is enforced by `accountCanAccessGuild`: admins → any guild; anonymous → their
scope; Discord-linked web accounts → guilds they are a member of.

## Environment

- `WEBAUTHN_RP_ID` — registrable domain of the dashboard (no scheme/port). Falls back to
  `WEBSITE` from `setting.json`, else `localhost`.
- `WEBAUTHN_ORIGIN` — full dashboard origin the browser reports (e.g. `https://amhra.xyz`).
  Falls back to the site in `setting.json`, else `http://localhost:3000`.

## Auto song suggestions (radio)

A member's own "start with radio" choice (`startRadio` in `data/userSetting.json`, set on
the dashboard's Settings tab), the server's starting choice and the per-player `autoSuggest`
flag enable radio mode. The radio keeps up to five picks (source: YouTube search, excluding
recent history) in a list of its own, `radioQueue` in the player's data, and plays them only
while the queue is empty: a song a person adds always goes first. `/queue` and the dashboard
show the list below the queue; the `removeRadioSong` song action (`{ url }`) takes one off it
for the rest of the session. The dashboard also lists clickable suggestions from
`/api/suggestions/:guildId`. Toggle radio from the dashboard (`autoSuggest` song action).

## Help tickets

The dashboard's `/help` page. Any signed-in web account (not a visitor link) opens tickets
and sees its own; `Tickets` admins see everyone's and answer them. Kept in
the database's `HelpTicket` table (lib/tickets.ts, rules in lib/ticketPlan.ts;
[RECORDS.md](RECORDS.md)). Kinds: `help`, `bug`, `privacy` (data requests), `other`.
A ticket is `open` (waits on the team), `answered` (the team wrote last) or `closed`;
anyone writing in a closed ticket opens it again. Closed tickets are deleted a year after
closing. Limits: 5 not-closed tickets per account (opening a closed one again counts),
10 new a day and 50 messages a day per account, 100 messages a ticket, 4000 characters a
message. The person sees answers as from the team, not who wrote them.

| Route | Who | Does |
| --- | --- | --- |
| `GET /api/tickets` | signed in | own tickets; `staff` and `waiting` (count of open) for Tickets admins |
| `POST /api/tickets` | signed in | `{ category, subject, body }`; 429 `too-many-open` / `too-many-today` |
| `GET /api/tickets/:id` | owner or staff | the ticket with its messages |
| `POST /api/tickets/:id/reply` | owner or staff | `{ body }`; the owner gets 429 `too-many-messages-today`, or `too-many-open` when it would open a closed ticket again |
| `POST /api/tickets/:id/status` | owner or staff | `{ status: "open" \| "closed" }`; the owner opening one again gets 429 `too-many-open` at the limit |
| `GET /api/admin/tickets` | Tickets | every ticket, `?status=` to narrow, waiting on the team first |
