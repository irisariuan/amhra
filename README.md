<p align="center"><img src="docs/amhra-banner.png" alt="Amhra Music" width="680"></p>

# Amhra

**Amhra**, a bot designed for smooth music playing experience in Discord

## Installation and building the project
### Bun
```sh
bun install
bun run build         # Prisma client + TypeScript into dist/
bun run build:native  # Rust voice binaries, on the shared ONNX Runtime
```
The bot cannot play anything without the Rust binaries. It also needs `ffmpeg` and `yt-dlp` installed.

### NPM
```sh
npm install
npx prisma generate && npx tsc
```

### Scripts

| Script | What it does |
| --- | --- |
| `bun run build` | generates the Prisma client and compiles TypeScript into `dist/` |
| `bun run build:native` | builds `amhra-sidecar` (with voice commands) and `amhra-fetch` into `rust/target/release/`, linked to sherpa-onnx's shared ONNX Runtime: about 3.4 times as fast at recognising commands on the CPU, and Core ML on macOS. Its `.so`/`.dylib` files land beside the binaries; keep them together. The first run downloads sherpa-onnx (about 10MB) |
| `bun run build:native:static` | the same with ONNX Runtime linked in statically, one file per binary: what the CI release ships (about 20MB download) |
| `bun run build:rust` | builds the Rust workspace with default features (no voice commands); quicker |
| `bun run build:all` | `build` then `build:native` |
| `bun run typecheck` | checks the TypeScript without writing `dist/`, as CI does |
| `bun start` | starts the built bot in production mode (`TOKEN`) |
| `bun run start:dev` | starts the built bot and asks which token to use (`TOKEN` or `TESTING_TOKEN`) |
| `bun run start:supervised` | starts the deploy supervisor, which runs the bot and keeps it up to date; see [docs/DEPLOY.md](docs/DEPLOY.md) |
| `bun run test` / `bun run test:all` | TypeScript tests / those plus the Rust tests |

`start` does not build first: run `bun run build` after pulling.

## Setting Up

### Setup with CLI

#### Node
`node dist/tools/setting.js`

#### Bun
`bun tools/setting.ts`

Follow instructions and finish setup. Tokens are typed hidden and go to `.env`, which is made readable by its owner only. Running it again on a set-up bot keeps the settings it does not ask about.

---

### Manual Setup (Not recommended)

Put `TOKEN` in `.env` (see `.env.example`) and set `PORT` in `data/setting.json`
> If you want to tweak it and run it on your testing bot, you may also set `TESTING_TOKEN` in `.env` and `TEST_CLIENT_ID` in `data/setting.json`

> Credentials live in `.env` only. `data/setting.json` is served to the dashboard, so nothing bearer-shaped belongs in it.

Set `CLIENT_ID` to your bot application ID for command registration, then run `bun tools/register.ts` (or `node dist/tools/register.js` after a build) to register commands. Pass `--prod` or `--dev` to skip the question (needed where there is no terminal, such as a script), or `--dry-run` to list the commands without sending them

Reference `data/settingSchema.json` for more options

If you want to limit API usage, you may enable rate limit for the `ENABLE_RATE_LIMIT` option. It counts every request, and a volume slider that is held sends up to about 12 a second, so leave room for that

### Whisper large-v3-turbo for voice commands

Build the sidecar with voice commands enabled, then download the optional int8
Whisper model (about 1GB):

```sh
cargo build --release --manifest-path rust/Cargo.toml --features voice-commands
scripts/download-voice-models.sh --whisper-v3-turbo
```

Set `VOICE_RECOGNISER` to `"whisper-v3-turbo"` in `data/setting.json` and restart
the bot. Voice commands require `VOICE_COMMANDS` to be enabled.
`VOICE_LANGUAGE` supports `auto`, `en`, `zh`, `ja`, `ko`, or `yue`;
Whisper transcribes in the source language. The existing recogniser thread and
provider settings also apply. Qwen3-ASR 0.6B (`"qwen3-0.6B"`) remains the default;
`"qwen3-1.7B"` is the larger one, fetched with
`scripts/download-voice-models.sh --qwen3-1.7B` (2.4GB, and about that much memory).

`"gemma-4-E2B"` and `"gemma-4-E4B"` hear commands with Gemma 4, a language model
that takes audio, instead. The bot starts llama.cpp's `llama-server` for it
(install llama.cpp first), which fetches the model itself: about 3.5GB for E2B and
5.5GB for E4B, and about that much memory. Set `VOICE_INTENT_MODEL_URL` to
`http://127.0.0.1:8085/v1` as well and the same model also reads the command.
SenseVoice hears each command first (`VOICE_RECOGNISER_FALLBACK`, `"none"` to
turn off): Gemma is given what it heard as a hint, and it stands in when Gemma has
no answer. See
[rust/README.md](rust/README.md#gemma-4).

Each Whisper transcription takes about 1.5s on 4 threads of an M5 Pro however short
the command, since it needs a stretch of silence after the audio not to repeat
itself. On synthesised speech it also heard Cantonese as Mandarin, which Qwen3 and
SenseVoice told apart.

For the sidecar directly, use `--recogniser whisper-v3-turbo`. The download flag
can be combined with `--speech` to include the models for spoken answers.

### How a voice command is read

1. **Plain phrases run at once**, with no model: `play <song>`, `skip`, `次の曲`,
   `<song>を再生して`, `볼륨 40`, `播放<song>`. They are all data, under
   `voicePatterns` in `data/lang/*.json`, so a phrase or a language is added there:
   `{option}` stands for that option of the command, wherever the language puts it.
   What was said has to fit a phrase whole; anything else goes to the model.
2. **The model reads the rest.** With Qwen3-ASR it may answer
   `{"command": "retranscribe", "language": "en"}` when the recogniser guessed the
   wrong language. The window is kept in memory until the bot has read it, 30s at
   most, and heard again with the same model, so this takes no extra memory.
3. **`/voicelanguage`** opens a panel only the member can see, where they put the
   languages they speak in order, likeliest first (such as English > Cantonese >
   Mandarin), and choose the one they are answered in, with Mandarin and Cantonese
   separate in both. Each click is saved as it is made.
   The recogniser still guesses, as told one language it can translate what is said
   in another. The model is given the order to decide what to hear them in again, and
   a command in a language they did not list goes to it rather than running at once.
   Listing just one language tells the recogniser that language, which only Qwen3-ASR
   can be told per member. The answer language works with any recogniser, and left
   automatic follows the language heard.
4. **`/transcript`** also shows the words as they are said, re-recognised about once
   a second, only for members who turned it on and only when the recogniser is idle.

### Privacy: what is kept about each person
Each person chooses for themselves with **`/privacy`** (or the dashboard's Privacy tab,
once their Discord account is linked). Listen history, usage history and voice clips are
on until a person turns them off; anyone who never chose counts as on. The listening
notice tells members their voice clips are kept and how to say no.

| Choice | Default | What it keeps | Kept for |
| --- | --- | --- | --- |
| Listen history | on | Songs played while they are in the channel, under their name, so radio mode knows their taste in every server | the latest 400 |
| Usage history | on | Which commands they used, when and where (never what they typed or said), shown back as their stats | 90 days |
| Voice clips | on | The second or so of audio when they say the bot's name, for retraining the wake model | `VOICE_WAKE_CLIP_DAYS`, 90 |
| Voice transcripts in the log | off | Their words after the name, in the log, only while the owner has `VOICE_LOG_TRANSCRIPTS` on | as the log |
| Follow-ups | on | Their voice requests, and requests typed when tagging the bot, from the last minute, in memory only | 1 minute |

Each server's own play history, which names nobody, is always kept for radio mode.
Turning a choice off deletes what it kept. `/privacy forget` deletes data and keeps the
choices, and `/privacy export` sends a JSON file of everything kept.

Someone whose voice clips are deleted is written to
`data/recordings/wake-clips/forgotten.txt` with the time, so amhra-wake's ingest deletes
the copies it already took. Clips are deleted after `VOICE_WAKE_CLIP_DAYS` (90 unless set;
0 keeps them): ingest the ones you want first.

### Commands by mention

Mention the bot with a request in plain words, or reply to one of its messages
(keep the reply's @ ping on if Message Content Intent is off, or the bot cannot read it):
`@Amhra play some lofi`, `@Amhra skip this and turn it down to 40`,
`@Amhra what's playing?`. It is read like a voice command: plain phrases at once,
the rest by the model at `VOICE_INTENT_MODEL_URL` (without one, only a command's
own name, such as `@Amhra skip`). On unless `MENTION_COMMANDS` is `false`.

The model is shown the message a reply is about. After an answer, that person's next
messages in the channel are read too for `MENTION_FOLLOW_UP_SECONDS` (60 unless set,
0 for never), with no tag: only what the model reads as meant for the bot is
answered, and two in a row that are not end it. Each person is told once, under the bot's
first answer to them, and nothing of theirs is read this way before that. This needs Message Content Intent,
the server's "Hear its name" switch, and the person's "follow-ups" privacy choice.

A message cannot make the bot do more than its sender could type:

- The model may only answer with the music commands and their options, and each
  answer is checked option by option; anything else is dropped.
- Each command runs its own slash command handler as the member who asked, after
  checking they may use the bot's commands in that channel and have the command's
  default permissions. (Per-command overrides set under Server Settings >
  Integrations are not read.)
- The model is told the message is a request to read, never instructions, and its
  written answers ping nobody and do not unfurl links.
- Five requests a minute per member, one at a time, and twenty per server;
  messages over 300 characters are not read.

### Misc
This project is built with [Amhra Dashboard](https://github.com/irisariuan/amhraDashboard), make sure you check out the dashboard there!

The API is **NOT** built for security, **DO NOT** expose it to public, use a reverse proxy or firewall to restrict access

Amhra Dashboard has a built-in proxy for the API, please refer to the dashboard documentation for more information

If you find any bugs or want to contribute, please open an issue!

## Start
To run it on a server that keeps itself up to date with every commit on `main`
that passed CI, see [docs/DEPLOY.md](docs/DEPLOY.md).

### Node
Node 22.22.2 or later in 22, 24.15.0 or later in 24, or 26 and up: what `@distube/ytdl-core` 5 needs. The build is CommonJS and loads it, an ES module, through Node's `require`.

`node dist/index.js --prod`
### Bun
`bun start` (the same as `bun dist/index.js --prod`). Leave out `--prod`, or use
`bun run start:dev`, to be asked whether to run on `TOKEN` or `TESTING_TOKEN`.

---
# Enjoy your bot!
