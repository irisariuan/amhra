# What the bot keeps in the database

Besides accounts ([ACCOUNTS.md](ACCOUNTS.md)), PostgreSQL holds what the bot remembers. It used to
be files in `data/`.

| Table | What | Kept for | Old file |
| --- | --- | --- | --- |
| `HelpTicket` | help tickets | a year after closing | `tickets.json` |
| `ModLogEntry` | moderation logs | 30 days, 500 a server | `modLog/` |
| `CommandUse` | commands each person used | 90 days, 1,000 a person | `usageHistory.json` |
| `Listen` | songs heard, by server and by person | the last 400 of each | `listenHistory.json` |
| `PlayCount` | plays counted against play limits | the limit's period | `playLimitLog.json` |
| `SavedSetting` | settings and rules, one row per server, person or level | until changed | see below |

`SavedSetting` holds every store of `lib/settingStore.ts`: `userSetting`, `guildSetting`, `songBans`,
`playLimits`, `memberBlocks`, `commandsOff`, `aiReview`, `botPresence`, `youtubeProxies` (addresses
encrypted, as before), `lyricsDelay`, `looks`, `songLinks`, `addedFonts` (the files are in `data/fonts/`) and `dashboardLinks`.

Not in the database: `data/setting.json` and `.env` (read before it can be reached), the bot's log,
wake clips, the song cache, the AI review answers and `~/.amhra`.

## Turning it on

```bash
bunx prisma db push
```

It only adds tables. Until it has run, everything stays in the files and the log says so. Within five
minutes of it, the running bot copies the files over; no restart is needed.

## The move (`lib/records.ts`)

| | First two weeks | After |
| --- | --- | --- |
| What counts | the files | the database |
| The other one | the database, a copy | settings only: their files, a copy |
| At start | the database is made to match the files | the bot reads the database |
| Going back to an older version | loses nothing | loses the records; settings, bans and `/privacy` deletes made there are undone when the newer version is back |

Every six hours the bot checks whether the database has been in use for 14 days and holds exactly
what the files do. When both are true it deletes the old files, except the settings'. If they differ,
it brings the database level and looks again at the next check.

The bot always answers from memory, so music never waits for the database.

**When the database is down** the bot plays on. In the first two weeks the files have everything.
After that, what it has not taken yet waits in `data/recordsUnsaved.json`, also over a restart, and
goes in first when it is back. A bot started while it is down has its settings, bans, blocks and
privacy choices from the files, and no history or tickets until it is back.

A full or read-only database counts as down. A single row it can never take goes to
`data/recordsRefused.json`, is tried again every six hours, and counts for the bot meanwhile.

**Deleting** (`/privacy forget`, `delete-account`, turning a choice off) reaches both places. It does
not reach files put aside as `.damaged` or `.old`, which are deleted after a week.

**An old `data/` put back**, from a backup made in the first two weeks, does not count: the database
knows it has taken over. The old files are put aside as `.old` for a week.

**Files edited by hand:** after the two weeks, edit on the dashboard instead. A settings file changed
or deleted by hand is put back from the database at the next start.

**A file that cannot be read** is put aside as `<file>.damaged` for a week, and what the database has
is used in its place. (A broken settings file is replaced if the database has it, else left to mend.)

## One bot folder per database

`data/recordsInDatabase.json` has an id that is also in the `RecordsInfo` table. A second folder on
the same database, such as a developer's, has another id: it logs an error and keeps to its own files.

To move the bot to a new folder or machine, copy `data/` with it. If that file is lost, stop the bot
and write it again from the `RecordsInfo` row: `{"owner": "<owner>", "finished": "<finishedAt>"}`,
without `finished` if that is empty.

## Backups

Nothing here makes one. Back the database up on the host, for example with `pg_dump`. A backup keeps
what people have since deleted, so delete old ones, and say in the privacy policy how long they stay.

## Tests

`test/records.test.ts` uses a database in memory, or a real one in `TEST_DATABASE_URL` (an empty
one: it clears these tables).
