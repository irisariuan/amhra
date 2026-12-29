# Deploying: CI, releases and self-upgrade

Only a commit on `main` that passed CI ever reaches a running bot, and the bot
moves to it on its own once no server would notice.

```mermaid
flowchart LR
    A[Push to main] --> B{CI passes?}
    B -- no --> X[No release. Nothing changes]
    B -- yes --> C[GitHub release build-N<br/>binaries + release.json]
    C --> D[Supervisor on the host<br/>stages it beside the bot]
    D --> R{Can the changed<br/>code be replaced?}
    R -- yes --> S[Goes in at once,<br/>music plays on]
    R -- no --> E{Every server quiet<br/>for a minute?}
    E -- not yet --> E
    E -- yes --> F[Bot exits, supervisor<br/>swaps in the new build]
    F --> G{New version<br/>stays up 2 min?}
    G -- yes --> H[Done]
    G -- no, crashed twice --> I[Old version back,<br/>release marked failed]
```

## 1. CI and releases

`.github/workflows/ci.yml` runs on every pull request and every push to `main`:
Rust tests and clippy, the voice-commands build, the TypeScript typecheck and
tests, and a release build of the Rust binaries for macOS (Apple silicon) and
Linux (x64).

On a push to `main`, and only when all of those passed, the `release` job
publishes a GitHub release called `build-<run number>`. It holds:

| File | What it is |
| --- | --- |
| `amhra-native-darwin-arm64.tar.gz` | `amhra-sidecar` and `amhra-fetch`, with voice commands |
| `amhra-native-linux-x64.tar.gz` | the same, for Linux |
| `release.json` | the commit, its message, and the SHA-256 of each file |

A failing commit gets no release, so the host has no way to pick it up.

A version is written the same way everywhere, `build-290 (3d416d2)`: the release and its
commit, as GitHub titles it (`lib/version.ts`). That goes for `/version`, the log, the
supervisor's messages and the dashboard. A commit without a release shows as `3d416d2`.

## 2. The supervisor on the host

`scripts/deploy/run.ts` is what launchd (or systemd) runs instead of the bot.
It starts the bot and starts it again whenever it exits. Around that it:

1. **Stages** the newest release every 5 minutes (`stage.ts`): checks it is on
   `main` and newer than what runs, builds it in `~/.amhra/staging` (Rust
   binaries from the release, checked against `release.json`; then `bun
   install`, `prisma generate`, `tsc` and the tests), and records it as pending.
   The running bot is not touched.
2. **Applies** it when the bot exits asking for it (`apply.ts`): fast-forwards
   the live checkout and moves in `dist/`, `node_modules/` and the binaries.
   `data/`, `.env`, the cache and models stay where they are. A tracked file
   edited on the host that the release changes too (often `bun.lock`) is put
   in a git stash first, and the deploy history says so; `git stash pop`
   brings the edit back. Wait for the two minutes below before that: a rollback
   refuses while such a file is edited.
3. **Rolls back** if the new version exits on its own twice within two minutes
   of starting: the old commit and build go back, and the release is marked
   failed so it is not tried again. The next release gets a fresh try. The
   dashboard shows a failure until a later release is applied; the deploy
   history keeps it.
   Do not `git pull` the live checkout by hand during those two minutes: the
   rollback expects the checkout where the apply left it, and a hand pull can
   be undone by it or leave it nothing to roll back to.

State lives in `~/.amhra/state.json`; the build that ran before the last
upgrade is kept in `~/.amhra/previous`.

Every write also updates `state.json.bak`. If `state.json` is ever damaged, the
bot and the supervisor go on from that copy and keep the damaged file as
`state.json.damaged`.

## 3. When the bot upgrades itself

One bot process serves every server, so an upgrade restarts all of them at
once. Instead every server gets a veto. A server holds the upgrade while:

- a song is playing there, or the queue is between songs (not paused), or
- people are in the voice channel with the bot, or
- a song is scheduled to play there.

Once no server holds it for a full minute, the bot applies the release and
restarts, which takes a few seconds. A server where the bot sits alone in a
channel does not hold it; the bot's own auto-leave also frees a server after it
has been idle for `AUTO_LEAVE`.

Some releases are left for a person: when `prisma/schema.prisma` changed, the
database needs `bunx prisma db push`, so the bot logs that and waits for an
admin to apply it from the dashboard's Overview instead.

| Setting / button | Effect |
| --- | --- |
| `AUTO_UPGRADE: false` in `data/setting.json` | never upgrade alone; only the dashboard's Apply does |
| Overview: Apply update | apply the staged release now, cutting off whoever is listening (unless it can go in without a restart) |
| Overview: Restart | restart on the same version |

There are three ways round waiting for every server: a release that only
changed code which can be replaced goes in without a restart (below), the Rust
voice binary moves on per server (4), and maintenance windows (5).

### Without a restart

When a release is built, the supervisor compares its compiled code with what
runs now and looks at each module that changed (`scripts/deploy/hotPlan.ts`):

| Changed | How it goes in |
| --- | --- |
| Only docs, tests, comments or types | at once, nothing to replace |
| Commands, the dashboard's API, texts, and other code that is only functions and fixed values | at once, those modules replaced |
| The player, voice connections, schedules, listeners, timers: code with something in memory or running | restart, once every server is quiet |
| `index.ts`, the supervisor, packages, the database schema, Rust | restart (Rust alone: per server, 4) |

One module that needs a restart makes the whole release wait for one: old and
new code are never mixed. When in doubt it is a restart. The deploy history and
the supervisor's log say which it is, and for a restart, because of what.

```mermaid
sequenceDiagram
    participant S as Supervisor
    participant B as Bot (playing)
    S->>B: release is built, and can go in
    B->>B: tries the new code, then puts the old back
    B->>S: put the files in place
    S->>B: done (the old build is kept)
    B->>B: replaces the modules, makes the API again
    Note over B: same process, music never stopped
```

If the try fails, the release waits for a restart. If the bot falls over twice
within two minutes of a release going in, the supervisor rolls it back as after
a restart. For the first two and a half minutes after a start, or after the last
release that went in this way, no other does: until then that version can still
be rolled back. The dashboard's Apply update in that time restarts the bot; the
page says beforehand that it will.

The bot also restarts when the compiled code in the checkout is no longer what
it started from, as after a `bun run build` by hand: the supervisor then cannot
tell what is in memory.

The build to go back to is kept in `.dist/` in the checkout. `dist` is swapped by
two renames, and one cut short (a full disk, a power cut) is put right at once or
when the supervisor next starts.

A module may keep a cache in memory and still be replaced, once it is named in
`MAY_START_OVER` in `hotPlan.ts`: the cache then starts empty. Only name what is
filled again by itself. New state in a module that is not named there makes it
need a restart, so forgetting costs nothing worse. That also goes for state in a
closure (`const slot = limiter(8)`), state changed by another name or by a helper
function. A release also restarts the bot when a module was deleted or renamed,
when a changed module's exports are passed on by another (`export ... from`), and
when a new module is part of a circular import. The state is read from the code, so
it has limits: state changed only inside a package, or handed around in ways the
check cannot follow, is not seen.

`AUTO_UPGRADE: false` stops this too; the dashboard's Apply then still puts
such a release in without cutting anyone off. `AMHRA_HOT_UPGRADE=0` for the
supervisor makes every release wait for a restart, also one already built.

## 4. The Rust voice binary, per server

The Rust voice binary (`amhra-sidecar`, and `amhra-fetch` with it) can move to
a new build without the bot restarting, one server at a time:

```mermaid
sequenceDiagram
    participant A as Server A (playing)
    participant B as Server B (joins later)
    participant Old as Old voice binary
    participant New as New voice binary
    Note over Old: running, holds A
    Note over New: new build starts beside it
    B->>New: joins voice: new binary
    A->>Old: keeps playing, untouched
    A->>Old: leaves voice
    Note over Old: holds no server: stopped
    A->>New: next time it joins: new binary
```

This only happens when the release fits the code running now: Rust changed,
and the protocol between the two halves did not
(`rust/amhra-sidecar/src/protocol.rs` and its `bindings/`). The supervisor
checks that while staging, and copies those binaries to `~/.amhra/native/<commit>`.
The bot then starts the new one beside the old within half a minute; if it does
not start, or speaks another protocol version, it is dropped and the old one
carries on. The TypeScript side of the same release still waits for every
server to be quiet, or for a maintenance window.

While servers move over, both binaries run, so with large voice models loaded
(Whisper, Qwen3, Gemma) memory use is doubled for that time.
`VOICE_UPGRADE_PER_SERVER: false` turns this off.

## 5. Maintenance windows

A maintenance window is time the bot is off on purpose. Ten minutes before
(`MAINTENANCE_ANNOUNCE_MINUTES`), every server where the bot is in voice gets a
message in the channel it was last used from, or in the voice channel's chat.
At the start it says so again and goes offline. The supervisor puts in the
newest release, whoever was listening, and starts the bot when the window ends.
A release that needs `prisma db push` still waits for an admin.

| How | Settings |
| --- | --- |
| Once | Overview: schedule a window (start, length, reason) or cancel it (admin only) |
| Repeating | `MAINTENANCE_TIME` ("04:00"), `MAINTENANCE_TIMEZONE` ("Asia/Hong_Kong"), `MAINTENANCE_DAYS` (["sun"]; every day if empty), `MAINTENANCE_MINUTES` (15), all in the dashboard |

A repeating window is skipped, and not announced, when nothing new is waiting
(`MAINTENANCE_ONLY_WITH_UPDATE: false` to restart anyway). A one-off window
always runs. Register the new command once with `bun tools/register.ts`.

### Ending a window early

While the bot is offline nobody can sign in to the dashboard (sign-in goes
through the bot), so a window under way is ended from the bot's computer, as
the user the supervisor runs as:

    bun tools/maintenance.ts          # what is going on
    bun tools/maintenance.ts end      # end it now; the bot starts within 10 s
    bun tools/maintenance.ts cancel   # drop the scheduled one-off window

`end` clears `maintenanceUntil` in the state file, which the supervisor reads
again every 10 seconds, and sets `maintenanceEndedEarly` so the bot does not go
straight back offline for the same window. A supervisor from before this
change only reads the end once; restart it after `end` if the bot stays off.

## 6. In the dashboard

The admin dashboard's CI/CD tab reads `GET /api/admin/pipeline`:

- the last 10 CI runs and releases of this repository and the dashboard's
  (`AMHRA_DASHBOARD_REPO`), read from GitHub by the bot and kept for 2 minutes
  (30 seconds with `AMHRA_GITHUB_TOKEN`, which also lifts the 60-an-hour
  anonymous limit the supervisor shares);
- the commit running here, how many builds behind the newest it is, and what
  is staged, staging or failed;
- the deploy history: `history.jsonl` beside the state file, one line per
  staged, failed, applied, rolled-back or restarted release and per Rust-only
  switch. It keeps the newest 200 or so.

"Check now" (`POST /api/admin/pipeline/check`) sets `checkRequested` in the
state file; the supervisor looks at it every 5 seconds and checks for a
release at once. It only stages, which never touches the running bot.
Applying stays with the Update card on the Overview.

## 7. The dashboard

The supervisor can run the dashboard too and keep it on its newest release.
Set `AMHRA_DASHBOARD_DIR` to the dashboard's live checkout (with its `.env`)
and stop whatever started the dashboard before; the supervisor now starts it
with `AMHRA_DASHBOARD_START` (`bun run start`) and starts it again if it exits.
Set `AMHRA_GITHUB_TOKEN` too: each check then asks GitHub about two
repositories, and with the CI/CD page and "Check now" that can pass the
60-an-hour anonymous limit, after which the bot's own checks fail.

On every check, after the bot's, it builds the dashboard's newest `build-N`
release in `~/.amhra/dashboard-staging`, with the live `.env` files copied in.
A build goes in at once (the dashboard is down for a few seconds): it is
stopped, `.next` and `node_modules` are swapped, the checkout fast-forwards,
and it starts again. The old build is kept in `~/.amhra/dashboard-previous`; a
new version that exits twice within two minutes is rolled back to it and
marked failed. Its state is `dashboard` in the state file, and its events are
in the same history with `"part": "dashboard"`.

`AMHRA_DASHBOARD_UPDATE=0` runs the dashboard without updating it. Without
`AMHRA_DASHBOARD_DIR` nothing changes: the dashboard is run by hand.

## Setting it up

On the host, in the live checkout (on `main`, with your `data/` and `.env`):

```sh
git checkout main && git pull
bun install && bun run build   # prisma generate + tsc
bun run build:native           # first time only; later releases bring their own binaries
```

`build:native` links the shared ONNX Runtime, but the binaries in a release
are the static build. To keep the shared one on every upgrade, have the
supervisor build Rust on the host: `AMHRA_BUILD_RUST=local` and
`AMHRA_CARGO_FEATURES=amhra-sidecar/shared-onnxruntime` (see Options). The
supervisor already carries the `.so`/`.dylib` files along with the binaries.

To try it in a terminal before handing it to launchd or systemd, run
`bun run start:supervised` (Ctrl-C stops it and the bot). The bot alone, without
upgrades, is `bun start`, which is the supervisor's default `AMHRA_START`.

In a terminal the supervisor runs under a small launcher, so every restart
stays in that terminal: the bot's output keeps coming there and Ctrl-C still
stops everything. That includes a release that changes the supervisor itself:
the old one exits with code 75 and the launcher starts the new one in place.
Under launchd or systemd there is no launcher; they restart it as before.
`AMHRA_LAUNCHER=0` turns the launcher off.

### macOS (launchd)

Edit the paths in `scripts/deploy/com.amhra.bot.plist`, then:

```sh
mkdir -p ~/.amhra
cp scripts/deploy/com.amhra.bot.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.amhra.bot.plist
tail -f ~/.amhra/bot.log
```

The bot trims that file to the last 30 days, at start and every six hours, as
the privacy policy promises for its logs. If you send the output to another file
(`StandardOutPath`), set `AMHRA_CONSOLE_LOG` to its full path in the plist
(launchd does not expand `~`). If you send the output of a terminal run to a file
yourself, use `>>`, not `>`, or the file grows back with empty bytes.

### Linux (systemd)

```ini
# ~/.config/systemd/user/amhra.service
[Unit]
Description=Amhra (deploy supervisor)

[Service]
WorkingDirectory=%h/amhra
ExecStart=%h/.bun/bin/bun scripts/deploy/run.ts
Environment=PATH=%h/.bun/bin:%h/.cargo/bin:/usr/bin:/bin
Restart=always

[Install]
WantedBy=default.target
```

```sh
systemctl --user enable --now amhra
```

The output goes to the journal, which the bot does not trim. For the same 30 days
there, set these in `/etc/systemd/journald.conf`, then run
`sudo systemctl restart systemd-journald`. They apply to the whole journal, which
is deleted a file at a time, so each file should cover only a day.

```ini
[Journal]
MaxRetentionSec=30day
MaxFileSec=1day
```

### Options

| Variable | Default | |
| --- | --- | --- |
| `AMHRA_START` | `bun dist/index.js --prod` | how the bot is started |
| `AMHRA_CHECK_MINUTES` | `5` | how often to look for a release |
| `AMHRA_BUILD_RUST` | prebuilt | `local` builds the binaries on the host |
| `AMHRA_CARGO_FEATURES` | none | with `local`, e.g. `amhra-sidecar/shared-onnxruntime` |
| `AMHRA_STAGE_TESTS` | on | `0` skips the tests while staging |
| `AMHRA_HOT_UPGRADE` | on | `0` makes every release wait for a restart |
| `AMHRA_GITHUB_TOKEN` | none | only for a private fork or rate limits |
| `AMHRA_REPO` | `irisariuan/amhra` | where releases come from |
| `AMHRA_DASHBOARD_REPO` | `irisariuan/amhraDashboard` | the dashboard's releases and CI |
| `AMHRA_DASHBOARD_DIR` | none | the dashboard's live checkout; set it to have the supervisor run and update it |
| `AMHRA_DASHBOARD_START` | `bun run start` | how the dashboard is started |
| `AMHRA_DASHBOARD_UPDATE` | on | `0` runs the dashboard but never updates it |
| `AMHRA_DEPLOY_HOME` | `~/.amhra` | staging, backup and state |
| `AMHRA_CONSOLE_LOG` | `~/.amhra/bot.log` | the file of console output the bot trims to 30 days |

To stage by hand, from the bot's live checkout (it refuses any other folder): `bun scripts/deploy/stage.ts`.
