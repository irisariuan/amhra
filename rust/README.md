# amhra Rust workspace

Everything the bot does with audio: downloading, playing and listening. The
TypeScript bot decides what plays; these programs do it, and there is no other
way to play, so they have to be built or come with the release. They need
`yt-dlp` and `ffmpeg` on the machine for the songs YouTube does not give in Opus,
and for livestreams.

Without them the bot still runs. It says so in its log at start and on the
dashboard's Overview, answers whoever asks for music that its voice program is
missing, and starts playing within seconds of them being built.

| crate | what it owns | phase |
| --- | --- | --- |
| `amhra-audio` | WebM/Opus demuxing, Opus TOC parsing, `.idx` index, cache reader | 1, 3 ✅ |
| `amhra-fetch` | InnerTube extraction, ranged download, yt-dlp fallback | 1 ✅ |
| `amhra-voice` | gateway v8, UDP/RTP/AEAD, DAVE, player, volume, crossfade, receive | 2, 3 ✅ |
| `amhra-sidecar` | the long-lived process: RPC, per-guild playback, voice commands | 4 |
| `amhra-fleet` | helper bots: their logins, picking a free one, one sidecar each | — |

## Build

```bash
bun run build:rust
```

```bash
bun run test:rust
```

```bash
bun run lint:rust
```

Live tests talk to YouTube and are ignored by default:

```bash
cargo test --manifest-path rust/Cargo.toml -p amhra-fetch --test live -- --ignored
```

## Phase 1: fetching

`NATIVE_FETCH_BIN` in `data/setting.json` overrides the binary path; the default
is `rust/target/release/amhra-fetch`.

### When YouTube still asks for a sign-in: a browser

```json
{ "USE_BROWSER_FETCH": true }
```

With `USE_BROWSER_FETCH`, a track that every other way failed to get is played
in a real, signed-out Chrome or Chromium, and the audio its player loads is
kept (`lib/voice/browserFetch.ts`). `BROWSER_BIN` names the browser when it is
not found by itself. Try it on its own with
`bun tools/browserFetch.ts <video id>`. See `docs/YOUTUBE_BROWSER_CHECK.md` for
what was measured. It uses its own profile in `cache/browser`, never signs in,
takes the adverts out of the page before the player sees them (one that plays
all the same is skipped), and does not apply `DIRECT_STREAM_OVER_MB` or
`YOUTUBE_PROXIES`.

### Why it is faster

YouTube throttles an unranged GET to roughly playback speed. Measured on one
track: **32KB/s** for a plain GET against **7MB/s** for the same bytes requested
as ranges. So `amhra-fetch` never streams — it issues 1MiB ranged requests, four
in flight, and consumes them in order so the file on disk is contiguous at every
instant and a player can follow it while it downloads.

The demuxer runs over those same buffers on their way to disk, so the seek index
costs one pass over memory that is already hot: no second read, no ffprobe, no
extra process.

### What it produces

- `<id>.music` — the container exactly as YouTube served it, byte-identical to
  what yt-dlp would have written. Still playable in any media player.
- `<id>.idx` — a sidecar index, one entry per second, memory-mapped at playback
  for O(1) seek. ~1.7KB for a 3.5-minute track.

Both are written as `.temp.*` and renamed on success, so a failed or killed
download can never be mistaken for a cache hit.

### The client ladder

`src/profiles.json` lists InnerTube client profiles, tried in order. Copy it to
`data/youtube-clients.json` to change the ladder without rebuilding — when
YouTube retires a client, that is the fix.

The default guest order is `visionos`, `ios`, then `tv_samsung`. The first
two use direct URLs. The TV profile sets `needsPlayerJs` and `supportsCookies`.
Add that profile to an existing override to enable both features.

For JS profiles Rust fetches the current YouTube player, supplies its timestamp,
and sends the selected Opus format's challenges to local `yt-dlp-ejs` in Deno.
The native downloader still handles the media and index. This works with
`--no-fallback` and does not launch the yt-dlp executable. Install Deno and
`yt-dlp[default]` (tested with EJS 0.9.0). For a nonstandard install, point
`YOUTUBE_EJS_DIR` at the trusted local directory containing `core.min.js`
and `lib.min.js`. The default search checks the Python environment next to
the resolved yt-dlp executable. Deno receives no account data or network
permissions. If JS fails, the remaining profiles and normal fallback still run.

Run the native-only live check from `rust/` with
`cargo test -p amhra-fetch --test live native_js_profile_downloads_without_ytdlp -- --ignored`.

A URL can pass the player endpoint and still be refused by the media host —
YouTube bot-checks in both places — so a rejected download resumes the ladder at
the next profile rather than giving up on the native path.

### When every client is refused: the web page itself

After the last profile, and before yt-dlp, `amhra-fetch` does what a signed-out
browser does, without one (`src/web.rs`):

```text
home page        cookies of a guest
video's page     title, formats, the audio address
player script    turns the address's `n` into the value the audio host accepts
audio host       "I have up to 20 s, what is next?", over and over
```

The script is YouTube's own, 3.4 MB, kept in `cache/player` until its version
changes. It runs in QuickJS inside the program (about 1 MB, no files, no
network, limited in memory and time). Adverts are never asked for, but on a page
that has them YouTube holds the song back for some seconds, and the wait it asks
for is kept. It gives up after 45 s without audio, and says each step on stderr. It works through `YOUTUBE_PROXIES` and keeps to the size limit.
Results name it as the profile `web page`.

Try it alone, with no other client in the way:

```bash
echo '{"profiles":[]}' > /tmp/none.json
amhra-fetch <video id> --profiles /tmp/none.json --no-fallback --force --cache-dir /tmp/amhra-try
```

### Fallback

If every profile fails, `amhra-fetch` shells out to `yt-dlp` and indexes its
output the same way, logging why. yt-dlp is optional: a missing binary is
reported, not fatal. Audio that is not Opus (some videos only
have AAC) goes through `ffmpeg` on its way, so what is cached or streamed always
is.

A livestream is never downloaded: `amhra-fetch` refuses one, and the sidecar
streams it through yt-dlp for as long as it is on. It keeps the last 128 MB of it
to seek back in, a couple of hours.

The yt-dlp fallback supports Deno, Node or Bun with `yt-dlp-ejs`.
The bot names available runtimes in `YTDLP_JS_RUNTIMES`, one `RUNTIME[:PATH]` per line.
When running `amhra-fetch` by hand, set it yourself. Install yt-dlp with
`pip3 install -U "yt-dlp[default]"`, which brings `yt-dlp-ejs`. `--js-runtimes`
needs yt-dlp 2025.11.12 or newer. For uv use `uv tool install "yt-dlp[default]"`
so the solver is installed alongside the executable.

### Signed-out and signed-in sessions

Leave `YOUTUBE_COOKIES_FILE` empty for automatic guest cookies. To supply
a signed-out session or an authorized account, set `YOUTUBE_COOKIES_FILE` in the bot environment to
the absolute path of a [YouTube-only Netscape cookie export](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies).
Keep it outside the repository, readable only by the bot user (mode 600).
Restart the bot after changing the path. Replace an expired export in place.
Use a dedicated account. Bot users may request videos visible to that account.
On direct connections Rust tries cookie-capable profiles first. It reads the
export for each extraction, sends matching cookies to YouTube's watch page
and uses that session for the player request. Only exports with active
signing cookies get account authorization. For signed-out exports the native
client limits cookies to visitor, session, preference and consent fields.
See the [signed-out browser check](../docs/YOUTUBE_BROWSER_CHECK.md).
The native media client and guest cache never
receive account headers. Proxy routes stay anonymous. The direct yt-dlp
fallback uses a disposable copy of the same export.
The bot does not update the source file or read browser profiles.

### Proxies

When YouTube refuses the machine's address (`LOGIN_REQUIRED` from every client,
yt-dlp's included), add other ways out on the dashboard: Overview, Proxies. They
are kept encrypted in `data/youtubeProxies.json` and used from the next download
on. While that list is empty, the bot uses the one in `.env`, read when it starts:

```
YOUTUBE_PROXIES=direct,http://user:password@host:port,socks5://host:port
```

They are tried in this order until one works; `direct` is the machine's own
address. `amhra-fetch` tries its own client ladder over all of them, and then
yt-dlp over all of them. A proxy that does not accept a connection within three
seconds is passed over. The sidecar's direct streams and the bot's own yt-dlp
use the list too. Without it, everything connects directly.

- `http://`, `https://`, `socks5://` and `socks5h://` work.
- A malformed entry fails the download, naming its place in the list, rather
  than going around it.
- A proxy has to keep one outgoing address for a whole song: YouTube ties a
  download URL to the address that asked for it.
- Looking songs up (search, playlists, titles) still connects directly.

### Guest cookies

YouTube gives every browser that is not signed in a set of cookies that name it
as a visitor. Both downloaders keep theirs, so that YouTube sees one returning
visitor rather than a new one for each song. No account and no browser is
involved: the home page hands them to a plain request.

- They are in `cache/guests/`, one file for each way out (the machine's own
  address, and each proxy), in the format of yt-dlp's `--cookies`.
- They are kept only once YouTube has answered with them. When it refuses them
  as a bot, they are dropped and the download goes on once with new ones.
- Deleting the folder is safe.

They do not get around a refusal of the address itself; only another address
does.

## Interface

`amhra-fetch` writes progress lines to stderr and one JSON object as the last
line of stdout:

```json
{
  "ok": true,
  "videoId": "dQw4w9WgXcQ",
  "path": "cache/dQw4w9WgXcQ.music",
  "index": "cache/dQw4w9WgXcQ.idx",
  "bytes": 3433755,
  "frames": 10653,
  "durationMs": 213061,
  "itag": 251,
  "source": "innertube",
  "profile": "android_vr",
  "elapsedMs": 236,
  "fallbackReason": null
}
```

`amhra-fetch <video id> --captions` downloads nothing and lists the video's
subtitles instead, for the lyrics (`lib/youtubeLyrics.ts`):
`{"ok":true,"captions":[{"id":".en","language":"en","name":"English","auto":false,"url":"…"}]}`.

## Phase 2: voice transport

Built and unit-tested: gateway v8 (identify/resume with `seq_ack`, heartbeat
with missed-ack death, close-code-driven reconnect policy), UDP with IP
discovery, RTP framing, and both current AEAD modes.

```text
packet = rtp_header(12) ‖ AEAD(opus, aad=rtp_header, nonce=counter_be32‖zeros) ‖ counter_be32(4)
         0x80 0x78 seq:u16 ts:u32 ssrc:u32
```

The RTP timestamp advances by the packet's *real* sample count, read from the
Opus TOC, not a hardcoded 960 — a non-20ms source would otherwise drift against
the listener's clock.

The nonce counter is refused rather than wrapped when it runs out. Under AES-GCM
a repeated nonce is a key compromise, not a dropped packet.

### Measured: DAVE is mandatory

Answered on 2026-08-13 against a real guild. Identifying with
`max_dave_protocol_version: 0` is closed with **`4017 E2EE/DAVE protocol
required`** before the session opens — not a downgrade, a refusal. Retrying is
pointless (the same identify is re-sent), so 4017 is classified fatal.

With version 1 advertised, the handshake completes: `ready`, IP discovery,
`session description` with `dave version 1`, then `op25 external sender` once
the key package is sent.

The key package must be sent **unprompted** as soon as the session exists. The
server will not announce its external sender until it has one, so a client that
only answers `op25` waits forever for a message that is waiting on it.

### The remaining gate: a second participant

The handshake now stalls after `op25`, and the reason looks structural: the bot
is alone in the channel. MLS group formation is driven by `op27` proposals —
the server proposing who to add — and with one participant there is nobody to
propose. No group, no exported media key, no audio (and nobody to hear it).

So the last step needs a human in the voice channel:

```bash
cargo run --release -p amhra-voice --example play_file -- \
  --guild <GUILD_ID> --channel <VOICE_CHANNEL_ID> \
  --file cache/<id>.music --seconds 20
```

with `DEV_TOKEN` in the environment. Expected once someone else is present:
`op27 proposals` → `op28 commit_welcome` → `op30 welcome` or `op29 announce
commit` → `dave group ready` → audible audio.

## Phase 3: playback

`CacheReader` memory-maps a `.music` file and demuxes it incrementally, so a
frame handed to the player is a slice of the page cache — playback copies
nothing. A file still downloading is picked up by `refresh`, which remaps and
parses only the bytes that arrived since last time. Completeness is only ever
taken from something that knows (a finalised index, or the renamed file); a
truncated file can be named anything, and guessing here would end tracks early.

`Player` holds an ACTIVE and a STANDBY track and switches between them *on the
same tick* — the caller asks for a frame at the seam and gets one, rather than
getting nothing and asking again 20ms later. That is what keeps the RTP clock
and the listener's jitter buffer from ever seeing a gap. Running out of
buffered audio is reported as starving, not as the track ending, so a download
falling behind stalls instead of skipping the song.

`Volume` is the goal-A win. Opus has no gain field a receiver will honour, so
changing volume means decode, scale, re-encode. At volume 100 that entire path
is skipped and the frame passes through byte-for-byte — the codec is never even
constructed. The old pipeline paid decode + re-encode on every stream
regardless of volume, plus an ffmpeg process per track.

`Crossfader` mixes the tail of one track into the head of the next with
equal-power gains — linear ones sum to an audible dip in the middle. The fade is
the one moment both tracks must exist as PCM at once, so it is the one moment
the codec cost is unavoidable; it is paid per *track change*, not per frame. A
three second fade is 150 frames of work. `crossfade_ms = 0` keeps the hard cut
and stays entirely on the passthrough path. Skips use their own, much shorter
fade, because a skip should feel immediate rather than mixed.

The handover happens when the blend *starts*: the incoming track becomes the
current one at once, and the outgoing one is only mixed underneath it until it
fades out. So `Finished(first)` and `Started(second)` arrive together on the
first blended frame, and positions, skips and seeks from then on are about the
track coming in. The two ends of a blend are where the stream changes from the
source's own packets to re-encoded ones and back, so the codecs are warmed on
the last few frames the listener heard, and the mix is fed ahead by the
encoder's lookahead so every packet lines up with the source packets either
side. Measured on a steady tone, both ends stay within about 12% of the
source's level, where a cold encoder had dropped to under half for 40ms.

`Mixer` plays several queues at once. Each queue is a full player of its own,
named by the bot with `queueId` on `play` and the other per-queue commands
(`"1"` when left out), and made the first time it is named, up to
`MAX_QUEUES`. Each queue has its own gain (`setQueueVolume`), and `setVolume`
is the master over the sum. With one queue sounding and an overall unity gain,
frames still pass through byte-for-byte. While more than one sounds, or the
level is not unity, every queue is decoded, summed and encoded once per frame.
A volume change glides to its new level over 300ms (`VOLUME_GLIDE_MS`), so
turning a song up or down sounds like moving a fader, not a jump; a level set
while nothing is playing applies at once. Queues joining or leaving the mix
slide across one frame, which is enough to stop clicks. When the mix leaves the
free path, its codecs are first run over the last few packets the listener
heard, so the first re-encoded frame is only slightly quieter than the one
before it (about 11% on a steady tone, where cold codecs lose about half). That
is only done when the queue that was passed through is still sounding, so a new
song after a stop or a removal starts clean. The sum saturates instead of
limiting, so two loud tracks at full gain will clip, and turning one down fixes
it. `stop` silences one queue's track, or every queue's when `queueId` is left
out. `removeQueue` fades a queue out over one frame and then drops it, with
what it was playing and had armed.

`Loudness` levels songs, when `setNormalize` turns it on (the `normalizeVolume`
server setting, `NORMALIZE_VOLUME` for every server; off by default). It
measures each track the way YouTube does (BS.1770 integrated loudness) and gives
it one gain for the whole song, towards -14 LUFS: at most +12dB, never so much
that the loudest sample clips, and none under 0.5dB. The measuring is done on the
guild's audio thread in the time left after a frame is sent, a second of audio a
tick, spread over the track, and on the next track before it starts. A track
still downloading is only turned up once 30 seconds or a quarter of it is there.
Songs it changes are re-encoded, as at any volume but 100.

`amhra-sidecar --levels <video id> --part <n>` plays nothing: it writes how strong
the bass, middle and high sounds of five minutes of a cached song are, three bytes
every 40ms, and exits. The dashboard's glow moves by them. Five minutes take about
0.4 s.

Verified live end to end:

```bash
cargo run --release -p amhra-voice --example play_file -- \
  --guild <GUILD> --channel <CHANNEL> \
  --file cache/<a>.music --next cache/<b>.music \
  --seek 205000 --crossfade 3000 --seconds 20
```

which seeks near the end of the first track, blends into the second, and
reports `Finished(first)` and `Started(second)` as the blend begins.

## Streaming without the cache

```json
{ "NATIVE_NO_CACHE": true }
```

The sidecar then downloads each track itself, with the same client ladder and
ranged requests as `amhra-fetch`, and hands every chunk straight to the reader
that plays it. Nothing is written to `cache/`, and `amhra-fetch` does not need
to be built.

A track is held in memory, whole, for as long as it is loaded, so it seeks
both ways like a cached file; the buffer is sized once from the download's
length. It is freed the moment the track is done with — finished, skipped,
replaced as the next track, or stopped — and dropping a reader mid-download
closes its channel, so the download stops at its next chunk.

What that costs:

- A seek past what has arrived waits for the audio to get there.
- The next track is armed by starting its stream, so crossfades still work.
- A URL refused part-way through resumes under the next client only if that
  client serves the same itag at the same size, so the bytes line up.
- Before the first byte, it can fall back to yt-dlp.
  After playback starts it cannot restart the track.
- A track already whole in the cache is still played from there, since that
  costs nothing. A partial `.temp.music` is not trusted, because nothing is
  downloading it.

### Only the large ones

```json
{ "DIRECT_STREAM_OVER_MB": 200 }
```

Everything is cached as usual except tracks whose file is bigger than the
limit. The bot runs `amhra-fetch --max-bytes`, which reads the size of the
chosen format and stops before downloading anything when it is over, printing
`{"ok":false,"tooLarge":true,"bytes":N,"limit":N}`. The bot remembers the
track and asks the sidecar to stream it as above. A track already in the cache
plays from there whatever its size.

## Receiving

The first step towards voice commands: hearing the channel. Off unless the
sidecar is started with `--listen` (or `--voice-commands`, which consumes what
it hears; see below).

```text
UDP ─▶ transport open ─▶ SSRC → user ─▶ DAVE decrypt ─▶ Opus decode ─▶ 16 kHz mono PCM
        (crypto.rs)       (op 5)        (dave/decryptor.rs)            (receive.rs)
```

- **Attribution.** The server's `speaking (5)` is the only thing that ties an
  SSRC to a user, and it is sent when they start talking — so their first
  packets can arrive before it. Those are held for a second rather than
  dropped, which is what keeps the first word.
- **Transport.** Other clients send a header extension. Under the `_rtpsize`
  modes its 4-byte preamble is cleartext AAD and its body is encrypted with the
  payload, so it is cut off after decryption, along with any RTP padding.
- **DAVE.** Every member's key is exported from the group on each epoch change.
  The previous epoch, and a sender's previous generation, stay usable for ten
  seconds so frames in flight still open; replays are refused. DAVE truncates
  its GCM tag to 8 bytes, below what `aes-gcm` accepts, so the receive side
  builds GCM from `ctr` and `ghash` and checks the tag in constant time.
- **Decoding.** One decoder per SSRC, at 16 kHz mono, with loss concealment for
  gaps up to 100ms. No jitter buffer: a packet behind the stream is dropped.

Check it against a real channel, with someone talking in it:

```bash
cargo run --release -p amhra-voice --example record_users -- \
  --guild <GUILD_ID> --channel <VOICE_CHANNEL_ID> --seconds 30 --out recordings
```

with `DEV_TOKEN` in the environment. One `<user id>.wav` per speaker, plus
per-user counters of anything that failed.

## Voice commands

"Amhra, skip this song" → the song is skipped. The sidecar hears the name
and transcribes what follows into an `utterance` event; the bot reads a
command out of the text and runs it (see [In the bot](#in-the-bot)). Off
unless the bot's owner allows it and each server opts in.

```text
16 kHz PCM ─▶ keyword spotter ──"Amhra"──▶ window ─▶ end of speech ─▶ Qwen3-ASR ─▶ utterance
per speaker   (streaming, always on)  (from the name's end) (Silero, 500ms)  (one thread)
```

Nothing anyone says is transcribed unless it follows the wake word. Only the
keyword spotter hears everything. The VAD runs only between a detection and
the end of the command, and recognition only on that window. The code is in
`amhra-sidecar/src/voice_commands/`. The gate state machine and the
per-speaker bookkeeping sit behind small traits and are tested with fakes in
the default build. Only `sherpa.rs`, the real models, needs the feature.

### Setup

The feature is off by default. It links a prebuilt sherpa-onnx static library
(about 20MB, downloaded by its build script) and needs about 260MB of models
(a 180MB download).

```bash
scripts/download-voice-models.sh
```

```bash
cargo build --release --manifest-path rust/Cargo.toml -p amhra-sidecar --features voice-commands
```

or, faster, linking sherpa-onnx's shared build, whose onnxruntime recognises
commands about 3.4 times as fast on the CPU and can use Core ML on macOS
(below). Its libraries are copied next to the binary in `target/release/`, so
keep them together:

```bash
cargo build --release --manifest-path rust/Cargo.toml -p amhra-sidecar --features shared-onnxruntime
```

Then set `VOICE_COMMANDS` in `data/setting.json` (or the dashboard) and
restart the bot: it starts the sidecar with `--voice-commands` (which implies
`--listen`), `--wake-model models/voice/kws-emhara` and `--wake-keywords
training/wake/keywords.txt`. Flags, with paths relative to where the sidecar
starts:

| flag | default | |
| --- | --- | --- |
| `--voice-models <dir>` | `models/voice` | where the download script put them (gitignored) |
| `--wake-keywords <file>` | `data/wake-keywords.txt` | the wake phrases; edit and restart, no rebuild |
| `--recogniser <r>` | `qwen3-0.6B` | the speech recogniser: `qwen3-0.6B` or `qwen3-1.7B` (Qwen3-ASR, by size; `qwen3` still means 0.6B), or `sensevoice` (see [Qwen3-ASR or SenseVoice](#qwen3-asr-or-sensevoice)) |
| `--recogniser-threads <n>` | `2` | speech-recognition threads |
| `--recogniser-provider <p>` | `cpu` | `cpu`, `coreml` with `shared-onnxruntime` on macOS, or `gpu` (CUDA) with `cuda-onnxruntime` and `SHERPA_ONNX_LIB_DIR` at a sherpa-onnx GPU release; one the build lacks falls back to `cpu`, saying so |
| `--wake-provider <p>` | `cpu` | the keyword spotter's, the same way; the wake classifier only runs on `cpu` |
| `--speech-provider <p>` | `cpu` | the speech models', the same way |
| `--recogniser-language <l>` | `auto` | pin the recogniser to one language |
| `--wake-model <dir>` | the stock spotter | a fine-tuned one from [amhra-wake](https://github.com/irisariuan/amhra-wake) |
| `--wake-classifier <dir>` | off | the wake word classifier from [amhra-wake](https://github.com/irisariuan/amhra-wake), instead of any spotter (`VOICE_WAKE_CLASSIFIER`) |
| `--wake-clips <dir>` | off | save the audio each wake was heard in (below) |
| `--wake-clips-max <n>` | `2000` | stop saving after this many clips (about 75MB) |
| `--wake-chime` | off | chime in the call when the name is heard, chime again when the command has been taken down, and sound softly every few seconds until it is answered |
| `--wake-duck <gain>` | off | lower the music to this until the command is heard |

Even started this way, the sidecar hears a guild only while the bot says it
may: `connect` carries `listen`, and `setListen` changes it mid-call. Until
then the guild's packets are read off the socket and dropped before they are
decrypted.

If a model is missing, or the build lacks the feature, the sidecar sends one
`error` event and plays on without voice commands. Loading takes about a
second, briefly reaching 1.45GB; the process then holds about 1.05GB, nearly
all of it Qwen3-ASR's weights, and up to about 1.65GB once it has heard
commands of every length. With `--recogniser sensevoice`, about half a
second and 550–600MB.

The keywords file holds plain phrases. They are spelled into the spotter's word
pieces at load, using the model's own `bpe.model`, because sherpa-onnx only
reads pre-tokenised keywords. Every line is checked first: a token the model
lacks makes sherpa-onnx exit the process, and here that would end playback in
every guild. `:boost` and `#threshold` after a phrase tune it alone.

Spell how the name *sounds*. It is said "em-ha-ra", and to this model "em" is
the letter M, so the line is `M HARA`; `EMHARA` spells as `▁E M HA RA`, which
nobody says. `wake_wav --spell` prints how each line will be read.

Despite its name, that `bpe.model` is a SentencePiece *unigram* model, which
splits words differently from BPE. Spelling it as BPE produced piece sequences
the model never emits, and those keywords never fired. The spelling is now
checked against the reference keywords the model ships with, in a test that
runs whenever the models are present.

### Models

| role | model | licence |
| --- | --- | --- |
| wake word | `sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01` (streaming zipformer, int8) | Apache-2.0 |
| end of speech | Silero VAD (`silero_vad.onnx`) | MIT |
| speech to text | `sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25` (default) | Apache-2.0 |
| speech to text | `sherpa-onnx-qwen3-asr-1.7B-int8` (`--recogniser qwen3-1.7B`; `download-voice-models.sh --qwen3-1.7B`) | Apache-2.0 |
| speech to text | `sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17` (`--recogniser sensevoice`) | FunASR Model License 1.1 |

**Qwen3-ASR attribution.** The default speech recogniser is **Qwen3-ASR
0.6B** by the Qwen team, Alibaba Group
(<https://github.com/QwenLM/Qwen3-ASR>), under Apache-2.0, via the
sherpa-onnx int8 export. The download script fetches it file by file from
the exporter's Hugging Face repository, which here was about thirty times
faster than the GitHub release.

**Qwen3-ASR 1.7B** (`--recogniser qwen3-1.7B`) is the same model with a
larger language model. sherpa-onnx publishes no export of it, so the
download script takes a third party's
(<https://huggingface.co/thieunv-asilla/sherpa-onnx-qwen3-asr-1.7B-int8>,
made with the same export script and in the same layout), at one fixed
revision, and checks the weights' SHA-256. Its weights are 2.4GB where
0.6B's are 1GB. It has not been measured here: going by 0.6B, whose process
holds about what its weights weigh, expect about 2.5GB held and more in
use, and each command to take two to three times as long.

**SenseVoice attribution.** The speech recogniser is **SenseVoice-Small** by
Tongyi Lab, Alibaba Group (<https://github.com/FunAudioLLM/SenseVoice>), via
the sherpa-onnx int8 export. Its weights are under the [FunASR Model Open
Source License Agreement, version
1.1](https://github.com/modelscope/FunASR/blob/main/MODEL_LICENSE), which
allows use, copying, modification and sharing, provided the source and authors
are attributed and the model names are kept. Copyright (C) 2023-2028 Alibaba
Group. The weights are downloaded, never committed.

The download script deliberately fetches the **2024-07-17** export. The newer
2025-09-09 one is a Cantonese fine-tune (WSYue) and gives up other languages
for it.

The safe `sherpa-onnx` wrapper drops SenseVoice's detected language, and
cannot set the per-stream option Qwen3-ASR is pinned to a language with, so
the recogniser calls the C API directly. That is the one `unsafe` block, in
`sherpa.rs`.

### Behaviour

- **Window.** It starts where the spotter says the name *ended*, not where
  it fired. The spotter fires about 300–500ms late, by which time the command
  has often begun. The window closes on 500ms of silence or at 8s. With no
  speech within 2.5s of the name, it times out quietly.
- **None of the name in the window.** It used to start 300–400ms before the
  name's end, to be sure of a command's first syllable. But whatever of the
  name SenseVoice hears throws it off the word after: live, "skip non music"
  came back as "musicic." and "skipip, no music.", and "skip this song" as
  "tip us song." and "keep us on.". Spliced after the tails of 12 live wakes,
  a synthesised "skip" was heard 16 times in 48 with 400ms of the name before
  it, 36 with 200ms, 42 with 100ms and 46 with none; said in the same breath
  as the name, 34 in 48 with 300ms and 44 with none. Loudness and how the
  name's audio ends made no difference; silence in its place fixed it.
- **Waiting for the chime.** People tend to say the name, wait for the
  chime, then go on. The VAD often hears the name's tail as speech, so before
  this the pause closed the window on the name alone ("Ahara.", "Emharra."
  live). Until something has been said after the name was heard, silence does
  not close the window; once the 2.5s wait is over, it does. The cost: a
  command said in one breath and finished before the spotter fires (about
  450ms after the name) waits out the 2.5s. `--wait-for-speech-ms`,
  `--end-silence-ms` and `--max-capture-ms` change the three timings.
- **Silence Discord does not send.** Clients stop transmitting when someone
  goes quiet, so the gate thread feeds zeros in its place, for about a second
  after someone stops and for as long as a command is open. Otherwise a command
  would never end, and a name said last would never be recognised.
- **Where the name ended.** sherpa-onnx only counts the keyword's
  timestamps from the start of the stream until its first detection; after
  the reset that follows, they come back measured from somewhere else, and
  the lag worked out from them is nonsense. A lag outside 0.1–1s is taken to
  be the typical 0.45s instead, so later wakes on a stream start their window
  in the right place too. When the spotter puts the end early, a scrap of the
  name reaches the recogniser anyway ("Ehara play expectations."); the model
  reading the command, and the fallback, allow for that.
- **Padding.** SenseVoice drops the first syllables of audio that starts
  mid-speech. Measured: a whole clip came back as "Amra, skip this song.", but
  the gate's window of it came back as "Sip this song.". Each window gets 300ms
  of silence on either side.
- **Threads.** Receive thread, then a per-guild gate thread (spotter + VAD per
  speaker), then one process-wide recogniser. The queues are bounded at 500
  frames and 4 commands, and drop when full: a backlog of voice is worthless.
  None of this runs on the 20ms send thread.
- Someone who leaves mid-command takes the command with them.

### Tuning without Discord

```bash
cargo run --release -p amhra-sidecar --features voice-commands --example wake_wav -- \
  --verbose recordings/*.wav
```

Runs the same gate over WAV files (16 kHz mono, one speaker each), printing
every wake, timeout and transcript with its position and latency.
`--threshold`, `--boost`, `--keywords`, `--preroll-ms` and
`--recogniser-threads` try settings without editing anything. `--whole`
transcribes each file ungated for comparison, and `--dump <dir>` writes each
window out. Record real voices for it with `record_users --keep-gaps`:
without that flag the file has no silences, because Discord does not send
them, and commands never end.

Live, printing as it goes:

```bash
cargo run --release -p amhra-sidecar --features voice-commands --example wake_live -- \
  --guild <GUILD_ID> --channel <VOICE_CHANNEL_ID> --seconds 300
```

with `DEV_TOKEN` set, run from the repository root.

### Measured

All on an Apple M5 Pro, release build. The corpus was synthesised with macOS
`say`: 16 English voices, 6 Japanese, 5 Korean and 5 Taiwanese Mandarin. Each
says the name followed by a command, or the name alone. There are also 25
minutes of negatives: chatter in all four languages, plus near-miss sentences
("camera", "Tamra and Amy", "Alhambra", "Omar", "Hamra street"…).

| | |
| --- | --- |
| spotter + VAD | **0.9–1.0% of one core per speaker** (about 105× real time), on continuous chatter |
| recognition | 153ms mean, 217ms max per command (2 threads); 294ms on 1, 83ms on 4 |
| end of speech → text | **median 645ms, p90 695ms, max 719ms**: 500ms of that is the silence that marks the end |
| spotter lag | 280–480ms after the keyword ends |

Detection of "em-ha-ra", with the committed `data/wake-keywords.txt` (`M
HARA #0.1`). Each voice said it before a command (6 clips) and alone (1):

| | woke | notes |
| --- | --- | --- |
| English, 7 voices that say it clearly | **39/49** | Samantha, Shelley, Rishi, Flo, Daniel 6/7 each; Eddy 5, Reed 4 |
| English, all 16 voices | 45/112 | Sandy, Rocko, Moira, Grandpa and Fred: 0/7; they say "M-ra" or "gara" |
| Japanese, Korean, Mandarin voices | 0/59 | エムハラ, 엠하라, 艾姆哈拉: no spelling found them |
| false wakes | **0 in 25 minutes** | chatter in four languages plus near-miss sentences, at every threshold down to 0.02 |

The threshold is set low because nothing false fired even at 0.02, and recall
stops climbing at 0.1. The limit is the model. It is a 3.3M-parameter English
(GigaSpeech) spotter, and it does not follow the name as the Japanese, Korean
and Mandarin voices say it. Every alternative spelling tried (`EMU HARA`,
`M HALA`, `AIM HALA`…) found none of them.

How to read these. TTS voices invent their own pronunciation of a made-up
name, so these numbers show how the pipeline behaves, not how well it hears
real people. The first fix for misses is recordings of the server's own
members, from `record_users --keep-gaps` and checked with `wake_wav`: test
spellings against how they actually say it. Every extra spelling, and every
lower threshold, buys recall with false wakes.

Transcripts of the command after the name are good in English (mean text
similarity 0.89 to the script). On the earlier corpus they were poor for
Korean from the novelty voices; Yuna's were good, Eddy's and Flo's gibberish.
Short windows are sometimes taken for the wrong language. Pinning the language
per guild would help, since SenseVoice accepts one; it is not done.

**A wake model trained on the name.** Recall above is capped by the model, so
[amhra-wake](https://github.com/irisariuan/amhra-wake) fine-tunes the same spotter on recordings of the name
(icefall's own recipe, on a CPU, in minutes) and the sidecar loads the result
with `--wake-model models/voice/kws-emhara --wake-keywords
training/wake/keywords.txt`. On one member's real Discord recording, cut into
takes with every other take held out of training:

| | held-out real takes | false wakes in 32 minutes of unseen negatives |
| --- | --- | --- |
| stock spotter, `M HARA` | 1/11 | 0 |
| fine-tuned, threshold 0.25 | **9/11** | 3 (5.6 per hour) |

Live in a Discord call, the same speaker said the name 10 times followed
by commands: it woke 9 times, with no false wakes. Text arrived 650–790ms
after they stopped talking. The commands after the name came out rough
("how, I pay this song", "Em, I pre the song", "I'm, I stop it"), so
the bot's matching tolerates that (below).

Ten training takes from one speaker is very little, and training longer
overfits: later epochs heard every take but woke 25–80 times an hour on
sentences they had not seen. Recordings from more members are what would
improve it; amhra-wake's `spotter/README.md` has the steps and every number.

**A wake word classifier.** [amhra-wake](https://github.com/irisariuan/amhra-wake)'s `classifier/` trains a small
network on the name alone, from the collected wake clips screened for
conversation, and `--wake-classifier models/voice/wake-classifier` (the
`VOICE_WAKE_CLASSIFIER` setting) hears the name with it instead of any
spotter. Run through the sidecar's own gate (`wake_wav --wake-classifier`), it
scores exactly as in training: every held-out take, through simulated rooms
too, none of the call chatter the spotter woke on, and 0 false wakes in the 32
minutes of negatives (2 through rooms). It wakes about 100ms after the name
where the spotter takes about 450ms, and with the VAD it needs 0.32% of a core
per speaker against the spotter's 0.59%. On voices it has not heard there are
too few clips to say; that README has the numbers.

### CPU or Core ML

Recognition time per command, over the same 15 real commands (the held-out
evaluation takes and the training takes from `training/wake`), on an M5 Pro
with `wake_wav --provider <p> --recogniser-threads <n>`:

| build | provider | threads | mean | max |
| --- | --- | --- | --- | --- |
| static (default) | cpu | 2 | 141ms | 199ms |
| static | cpu | 4 | 76ms | 105ms |
| `shared-onnxruntime` | cpu | 2 | **41ms** | 57ms |
| `shared-onnxruntime` | cpu | 4 | **26ms** | 35ms |
| `shared-onnxruntime` | coreml | 2 | 52ms | 68ms |

The shared build's onnxruntime is what makes the difference; Core ML does
not. On the int8 model most operations are ones Core ML does not run, so it
hands them back to the CPU, and it takes 2s to load against 0.5s. The model
alone, through onnxruntime 1.31 in Python, told the same story (54ms on two
CPU threads against 64ms on Core ML for a 3s window). The static library's
onnxruntime has no Core ML in it at all: asking for it there is reported and
recognition stays on the CPU. Only recognition can move; the spotter and the
VAD take 20ms at a time from every speaker, which is the worst case for
handing work to another device.

Either way, 500ms of the wait after someone stops talking is the silence
that tells the gate they have finished.

### Gemma 4

`--recogniser gemma-4-E2B` or `gemma-4-E4B` hears commands with Gemma 4
(Google DeepMind, Apache-2.0), a language model that takes audio. The
sidecar does not load it. Each command's window goes as a WAV file, in a
chat request, to the OpenAI-compatible server `--recogniser-url` names,
which has the model as `--recogniser-model`; the answer is the transcript.
The wake word and the end of speech are still sherpa-onnx's, here.

The bot sets both flags from `VOICE_RECOGNISER`: the server is
`VOICE_INTENT_MODEL_URL`, or `http://127.0.0.1:8085/v1` if that is unset,
and the model `VOICE_INTENT_MODEL`, or `ggml-org/gemma-4-E2B-it-GGUF:Q4_0`
(or `E4B`). It starts llama.cpp's `llama-server` there, on Apple silicon
too, since `mlx_lm.server` takes text only; `llama-server` fetches the model
and its audio projector the first time. With `VOICE_INTENT_MODEL_URL` set,
the same server and model read the command afterwards, so one model is held
where there were two.

| | download | 
| --- | --- |
| `gemma-4-E2B` | 2.8GB and a projector of 0.6–1GB |
| `gemma-4-E4B` | 4.6GB and a projector of 0.6–1GB |

Expect about that much memory in `llama-server`, where Qwen3-ASR 0.6B and
Qwen3 4B together take about 3.5–4GB: on an 8GB machine E2B is the one that
fits. Gemma takes at most 30 seconds of audio; a command is at most eight.
It reports no language, so that is the one asked for or, as for Qwen3-ASR,
read off the writing.

**A second recogniser.** `--recogniser-fallback <r>` (the bot passes
`sensevoice` unless `VOICE_RECOGNISER_FALLBACK` says another, or `none`)
loads one of the sherpa-onnx recognisers too, so it adds memory: about
250MB for SenseVoice. It hears every window first, which for SenseVoice is
30–50ms before Gemma is asked, and does two things:

- **A hint.** What it heard, and the language it heard it in, go to Gemma
  in the text beside the audio, as what a less accurate recogniser made of
  it: to be corrected from the audio, and set aside if the speech is in
  another language. Told the language already (`VOICE_LANGUAGE`, or someone
  who speaks one), Gemma gets the words without the second's guess at the
  language.
- **A stand-in.** Its transcript is the one used when Gemma has none: its
  server is still loading the model, did not answer, or answered nothing.
  The log says each time, and why, but not the words.

What someone is still saying, for a member with `/transcript` on, is
taken down each second by the second recogniser alone: asked of Gemma, the
last of those requests would still be running when they stopped, and their
command would wait behind it. Without a second recogniser it is Gemma's.

When Gemma answers, the text is always Gemma's. The language is the
second's where Gemma's writing could be it, since the second tells Mandarin
from Cantonese by ear; where it could not be, as when SenseVoice takes
short English for Chinese on `auto` (see
[Qwen3-ASR or SenseVoice](#qwen3-asr-or-sensevoice)), it is read off what
Gemma wrote. How far a wrong hint pulls Gemma has not been measured.

**Tried**, with `gemma-4-E2B` in `llama-server` 0.9.0 on an M5 Pro, on five
commands synthesised with macOS voices (`wake_wav --whole`); not yet on
live speech, nor on the 8GB machine. The download was 3.2GB.

| | Gemma alone | with SenseVoice's hint | SenseVoice alone |
| --- | --- | --- | --- |
| "play the next song" | Play the next song | play the next song | Play the next song. |
| 瞬きを再生して | まばたきを再生して | まばたきを再生して | 瞬ば を 再生 して。 |
| 止めて | 止めて | 止めて | 止めて。 |
| 다음 곡 틀어줘 | 다음 곡 틀어 줘 | 다음 곡 틀어 줘 | 다음 꼭 틀 어 줘. |
| 暫停 (Cantonese) | 점팅, as Korean | 暂停 | 暂停。 |
| per command | 130–220ms, 900ms the first | 130–330ms | 90–150ms |

So Gemma does take the hint, where it had the language wrong, and sets it
aside where SenseVoice misheard a word.

Reading the command afterwards took the same model about a second the
first time, the instructions being 2,300 tokens, and 90–240ms after that,
with them cached. It must not think first: left to, it spent all 300 tokens
of its answer reasoning about 瞬きを再生して and answered nothing, which the
bot reports as not a command; that is what `--reasoning off` and the
request's `enable_thinking` are for. Given 1,024 tokens to think in it did
answer, but took 1–12 seconds over a command where it had taken 0.1–0.7,
and was wrong more often: it asked how loud for "turn it up a bit" and read
"play the next song" as play. So it is never asked to. Not thinking, E2B read 瞬きを再生して
as a search for 瞬き, "turn it up a bit" as the volume at 110, and 止めて as
pause; it read 다음 곡 틀어 줘 as play with nothing to play, where it means
skip.

### Qwen3-ASR or SenseVoice

Qwen3-ASR is an audio encoder and a 0.6B language model that writes out
what it heard; SenseVoice is a non-autoregressive model a quarter of its
size. Thirteen synthesised commands (macOS voices: six English, two each in
Japanese, Korean and Mandarin, one Cantonese), transcribed whole with
`wake_wav --whole --recogniser <r>`, `shared-onnxruntime`, two CPU threads,
M5 Pro:

| | Qwen3-ASR | SenseVoice |
| --- | --- | --- |
| per command | 230–360ms | 30–50ms |
| loading | 1.1s | 0.5s |
| memory, idle after loading | 1.05GB | 550MB |
| memory, peak in use | 1.65GB | 600MB |
| languages | 30, and Chinese dialects | 5 |

On these clips neither heard clearly better. Both missed "Blinding Lights"
(Qwen3: "lighting lights") and 米津玄師 (both wrote it out as sounds);
Qwen3-ASR got 아이유 where SenseVoice wrote 아유, and wrote "다음 곡으로
넘겨주어" for 넘겨 줘. On the one live recording here it kept more of the
speech ("…And then, and do do do do do." against SenseVoice's
"…the other time嘟."). Synthesised speech is the easy case; the reason to
prefer it is real voices, noise and accents, and that still wants measuring
on recordings of the server's own members.

Differences that matter downstream:

- **No number formatting.** Qwen3-ASR writes "thirty percent" where
  SenseVoice writes "30%"; the intent model reads either.
- **The language.** sherpa-onnx strips the `language English` Qwen3-ASR
  writes before the text and keeps nothing of it. Unpinned, the language is
  read off the writing: any kana is `ja`, any Hangul `ko`, Han with a
  character only Cantonese writes (嘅, 咗, 佢, 唔…) `yue`, other Han `zh`,
  Latin letters `en`. Cantonese without one of those ("暫停") comes back
  `zh`, and Japanese in kanji alone does too.
- **Pinning is per stream.** Qwen3-ASR takes the language each window, so
  a language per server would cost nothing more; SenseVoice's is per
  recogniser. Pinned, Qwen3-ASR writes in that language whatever was said,
  translating if it must: pinned to `en`, "次の曲にスキップして。" came back
  "Next track, skip."
- **Time grows with what was said.** It writes a token at a time, about
  35ms each on two threads. One thread took 400–600ms per command, four
  170–260ms. Output stops at 96 tokens, far more than an 8s command needs.

On a Raspberry Pi-class machine, several times slower per core and with
4–8GB to share with the intent model, `--recogniser sensevoice`
(`VOICE_RECOGNISER`) is likely the better fit.

**Memory.** The process's peak, measured over 40 commands of up to 8s, the
longest window the gate sends. It levels off rather than leaks: with 30s
clips in the mix, 42 and 140 commands peaked within 3MB of each other, at
2.1GB. That is also where the first figure given for it, 2.3GB, came from;
no command reaches 30s. Loading spikes to 1.45GB while onnxruntime
reads the 985MB of weights, then settles at 1.05GB; the rest of the peak is
what decoding windows of different lengths leaves behind.

onnxruntime's own options barely move it. sherpa-onnx reads them from a
file named in the provider string (`cpu:<file>`); peaks over the same 40
commands:

| option | peak | per command |
| --- | --- | --- |
| defaults | 1653MB | 320ms |
| `EnableCpuMemArena=0` | 1594MB | 320ms |
| `EnableMemPattern=0` | 1635MB | 320ms |
| both | 1608MB | 320ms |
| `SessionConfig.session.disable_prepacking=1` | no less | 2× slower |
| `max_total_len` 256 instead of 512 | 1690MB | 320ms |

Threads change the time (544ms on one, 228ms on four), not the memory.
None of this is used: 60MB is not worth writing an options file at startup
for. A smaller Qwen3-ASR takes smaller weights, which only exist for other
runtimes (4-bit GGUF and MLX builds), or SenseVoice.

**Pinning the language.** On `auto`, four of seven live takes of the name
said in English came back as Chinese ("什么号啊？"); pinned to `en` they read
"I Har." The pin is the recogniser's: sherpa-onnx takes a per-stream
`language` option, and SenseVoice ignores it (checked on the same takes), so
a language per server would mean loading a recogniser per language, about
250MB each. (That was SenseVoice; Qwen3-ASR is pinned per stream.)

### Speaking

With `VOICE_SPEECH` on, the bot says what a voice command does as it starts
it ("Skipping.", "Volume 40 percent."), after the chime, over the music
lowered to `VOICE_DUCK_VOLUME`. A command refused afterwards (nothing
playing, another channel) says why in the chat. Play is said once its search
has found something, with the video's title as found rather than as heard
("Playing Billie Eilish - bad guy.", "Added … to the queue."), leaving out
what is in brackets ("(Official Music Video)"); a search that finds nothing
says nothing. The phrases are the `VOICE_SAY_*` strings in `data/lang`,
chosen in `lib/voice/announce.ts`. Each member can turn it off for their own
commands with `/voicefeedback enabled:false`.

A command is answered in its own language, each with its own model through
sherpa-onnx (`src/speech.rs`), all fetched by
`scripts/download-voice-models.sh --speech` into models/voice:

| language | model | voice |
| --- | --- | --- |
| English, Japanese, Korean | Supertonic 3, int8 (145MB) | the first of its ten, female |
| Mandarin | Kokoro v1.0, fp32 (330MB) | zf_xiaoxiao |
| Cantonese | `vits-cantonese-hf-xiaomaiiwn` (114MB) | its one voice |

The sidecar uses whichever are there: without Supertonic, English falls to
Kokoro (af_heart) and Japanese and Korean are not said; without the
Cantonese voice, Cantonese is read by the Mandarin one. Chinese answers are
the bot's traditional-character strings, which Kokoro reads as they are and
the Cantonese voice is given in simplified characters (its lexicon has no
others). Each model trims the silence around what it says: Supertonic pads
every phrase with nearly half a second either side.

Kokoro, on an M5 Pro, makes a second of speech in 0.8 to 0.95s on one CPU
thread (0.7 for a long sentence), and takes 727MB loaded. Core ML saves
nothing: the fp32 model ran on the same CPU, and the int8 one aborts on Core
ML and produces only NaN on the CPU. Nor do the other two: through
`tts_check --provider coreml`, Supertonic took 15 to 20% longer per phrase
than on one CPU thread (and 2.5s to load against 0.2s), and the Cantonese
voice the same time either way. A Raspberry Pi class board, which this
is meant to run on, has several times less per core, so a new phrase takes
seconds there. So:

- **Fixed phrases are made once.** The bot sends every phrase that does not
  change (`prepareSpeech`) when the sidecar starts. Any not yet saved is
  synthesised in the background and saved under `<cache-dir>/speech`; from
  then on it is read back, and saying it costs no model time at all.
- **The rest when it is said.** A title or a number is synthesised when
  the command comes, on the one speech thread, ahead of any preparing, and
  remembered (64 phrases) but not saved, so the store never grows past the
  fixed phrases. One that is not ready within 8s is not said.
- **Each model only while it is needed.** It is loaded for the first phrase
  in its languages that is not saved and let go after a minute without
  another, so Kokoro's 700MB is not held while nothing new is said in
  Mandarin.
- **One thread** by default (`VOICE_SPEECH_THREADS`), so speech never takes
  more than a core from playback and recognition.

`examples/tts_wav.rs` speaks sentences to a WAV and times them, with no
Discord involved.

**Other languages.** Kokoro, as sherpa-onnx runs it, has no Japanese or
Korean: its Japanese voice reads kana as "Japanese letter" over and over.
`examples/tts_check.rs` speaks 13 of the bot's answers per language (10 fixed,
3 with a song's title) and hears them back through SenseVoice, which
understands all five, so a model can be judged in a language nobody here
listens to. One synthesis thread, M5 Pro; error is SenseVoice's character
error against the text, after punctuation, with Chinese compared in
simplified characters:

| model | language | per phrase | real time | error, fixed phrases | error, titles |
| --- | --- | --- | --- | --- | --- |
| Kokoro v1.0 (fp32, 330MB) | en | 859ms | 0.77 | 7.3% | 12% |
| Kokoro v1.0 | zh | 1166ms | 0.83 | 2.8% | 12% |
| Kokoro v1.0 | ja | — | — | unusable | unusable |
| Supertonic 3 (int8, 145MB) | en | 441ms | 0.26 | 2.4% | 15% |
| Supertonic 3 | ja | 460ms | 0.23 | 4.3% | 42% |
| Supertonic 3 | ko | 451ms | 0.23 | 3.6% | 36% |
| `vits-cantonese-hf-xiaomaiiwn` (114MB) | yue | 614ms | 0.54 | 11% | 15% |

Supertonic 3 is three times Kokoro's speed and as clear, but has no Chinese,
which is how the models above were chosen.
Its titles suffer from names in Latin letters read in Japanese or Korean
("BTS" came back 비스, "Lemon" レメヌ), which SenseVoice also struggles to
spell back. It speaks more slowly than Kokoro, 24s against 16s for the same
English. The Cantonese voice must be given simplified characters: its
lexicon lacks 這 and 過, and skips what it lacks; given simplified, SenseVoice
heard 12 of 13 as Cantonese. On a Pi 4, sherpa-onnx measures Kokoro at 7.6
times slower than real time on one thread, about ten times this Mac; at the
same ratio Supertonic would be about 2.4 and the Cantonese voice about 5.

### In the bot

Settings, in `data/setting.json` or the dashboard, read when the sidecar
starts:

| setting | default | |
| --- | --- | --- |
| `VOICE_COMMANDS` | off | let servers turn voice commands on |
| `VOICE_WAKE_MODEL` | `models/voice/kws-emhara` | |
| `VOICE_WAKE_KEYWORDS` | `training/wake/keywords.txt` | |
| `VOICE_COLLECT_WAKE_CLIPS` | **on** | save wake clips from servers that turned voice commands on |
| `VOICE_LOG_TRANSCRIPTS` | off | log what was heard after the name, for tuning the matching |
| `VOICE_WAKE_CHIME` | **on** | a chime in the call when the name is heard, another when the command has been taken down, and a soft sound every few seconds until the bot answers |
| `VOICE_DUCK_VOLUME` | `0.3` | the music's volume from the name until the command is heard; 1 leaves it |
| `VOICE_RECOGNISER` | `qwen3-0.6B` | `qwen3-0.6B`, `qwen3-1.7B`, `sensevoice` or `whisper-v3-turbo`, as `--recogniser`; a saved `qwen3` is read as `qwen3-0.6B`. Or `gemma-4-E2B` or `gemma-4-E4B` (see [Gemma 4](#gemma-4)) |
| `VOICE_RECOGNISER_PROVIDER` | `cpu` | `cpu`, `gpu` or `coreml`, as `--recogniser-provider` |
| `VOICE_WAKE_PROVIDER` | `cpu` | the same, for the keyword spotter |
| `VOICE_SPEECH_PROVIDER` | `cpu` | the same, for speech |
| `VOICE_RECOGNISER_THREADS` | `2` | threads for speech recognition |
| `VOICE_LANGUAGE` | `auto` | pin recognition to `en`, `zh`, `ja`, `ko` or `yue`, for every server |
| `VOICE_WAIT_FOR_COMMAND_MS` | `2500` | how long after the name to wait for the command; a pause for the chime does not end it within this |
| `VOICE_END_SILENCE_MS` | `500` | silence that ends a command; all of it is added to the wait for an answer |
| `VOICE_MAX_COMMAND_MS` | `8000` | the longest command |
| `VOICE_MEMORY_MS` | `60000` | how long what each member said is remembered for the next request; 15000 to 600000, applies at once |
| `VOICE_INTENT_MODEL_URL` | empty | an OpenAI-compatible server whose model reads every command; empty, only command names said first are understood |
| `VOICE_INTENT_MODEL` | Qwen3 4B | the model that server uses: `mlx-community/Qwen3-4B-4bit` on Apple silicon, `Qwen/Qwen3-4B-GGUF:Q4_K_M` elsewhere |
| `VOICE_INTENT_MAX_TOKENS` | `600` | the most tokens the model may answer a command with; an answer cut off there cannot be read |
| `VOICE_INTENT_TIMEOUT_MS` | `10000` | how long the model has to answer before the bot goes by command names |
| `VOICE_INTENT_MODEL_SERVE` | `true` | with the URL on this machine and nothing answering there, the bot starts the server itself |
| `VOICE_INTENT_PROVIDER` | the runtime's | for a server the bot starts: `cpu` is `llama-server -ngl 0`, on Apple silicon too instead of MLX; `gpu` is MLX, or `llama-server -ngl 999`; `coreml`, which neither has, is `cpu` |
| `VOICE_SPEECH` | off | say aloud what a voice command does, with the models in models/voice (see Speaking) |
| `VOICE_SPEECH_THREADS` | `1` | CPU threads for making speech |

- **Per-server opt-in.** Turned on in the dashboard's Server settings (Voice),
  by the server's admins or roles they allow, kept in `data/guildSetting.json` (gitignored). It takes
  effect in a call already under way, through `setListen`.
- **Telling people.** When the bot joins a call in a server that opted in,
  and when the server turns it on, the voice channel's chat says the bot
  listens for its name, what happens to what it hears, and how to turn it
  off. Members who join later are told too, at most every five minutes. With
  wake clips on, the notice says they are kept.
- **Reading the command** (`lib/voice/intentModel.ts`). With
  `VOICE_INTENT_MODEL_URL` set, every transcript goes to a language model on
  the same machine, which answers with any of the bot's music commands —
  play, pause, resume, skip, skipnonmusic, autoskipnonmusic, stop,
  disconnect, join, loop, queue, nowplaying, remove, volume, lyrics,
  relocate, and mix with its subcommands ("mix in some rain at 30
  percent", "stop the second mixed in song") — with its options, or none,
  or `speak`, `request_input` or `search` (below). One request may ask for several ("skip this and turn
  it down to 40"): the model answers with a list, at most five, and each is
  run in turn, finished before the next starts, as if typed one after
  another. One that is not a command is left out and the rest still run; one
  that fails stops the rest, since they may have counted on it. Only a
  `request_input` at the end listens for a reply. No action at all is `[]`. It is told each command's options
  from the slash command itself, and what it gives back is held to them:
  an option of the wrong type or out of range is left out, a command missing
  a required one is not run. Set the URL to `http://127.0.0.1:8085/v1` and
  the bot runs the server itself (`lib/voice/intentServer.ts`): on Apple
  silicon `mlx_lm.server` through `uv`, anywhere else llama.cpp's
  `llama-server`, which needs to be installed. It fetches the model the first
  time, restarts the server if it dies and stops it on exit; until it answers,
  the fallback reads every command. A server already answering on that port
  (LM Studio, Ollama, one started by hand) is used instead, and
  `VOICE_INTENT_MODEL_SERVE: false` leaves starting one to you. Qwen3 4B takes about 2.4GB and answers in about 175ms
  through the server, 1s for the first command.

  Asked for the other commands, it read 15 of 16 right ("set the volume to
  70", "loop this song", "remove song number two", "jump to two minutes",
  "play bad guy next") and took "I love the lyrics of this one" for lyrics.
  With all of them to choose from it also reaches for them on chatter:
  "display the queue", "what song is this" and "Mhar, that volume is 50%."
  ran queue, nowplaying and volume.

  It understands requests said any way: of 9 new phrasings ("turn it off",
  "get out of the call", "I want to hear bad guy by Billie Eilish", "A play
  expectations by Olro Drigo."), it read all but 2, and left 3 bits of
  chatter alone. What the recogniser garbles it gets wrong more often: on 82
  labelled live transcripts and near misses it got 58 right, where per-language
  word lists of names, fillers and mishearings (since removed) got 73. It took
  "live this song" and 下一首歌是什么 ("what is the next song") for commands,
  and read "play the song" as a search for a song called that. Qwen3 1.7B got
  47, and a 27B model 69 at 343ms and 15GB.
- **Looking songs up** (`search`). For a particular version ("the live
  version of hotel california", "a cover of creep"), a song described
  rather than named, or a question about a song that is not playing ("who
  sings bad guy"), the model searches YouTube first. The bot sends it the
  top five results, numbered, with channel, length and link, and asks
  again: it plays one by its number (`"result": 2`, turned into that
  result's link), answers from them with `speak`, or asks which with
  `request_input`. The results stay in the conversation, so "the second
  one" said back picks from them. A link it gives that was not among the
  results is not played: it made it up. At most two searches a request. A
  search adds about 1.5s; a plain "play shape of you" is played without
  one. Measured by hand on 13 requests, it searched for each version,
  description and question, picked the fitting result, and answered "who
  sings bad guy" from them; given the results as links to copy, it once
  played a link that was not there, so it picks by number.
- **When there is no model** (`lib/voice/intent.ts`): no URL set, or no
  answer within 3s. A command's own slash command name, in any of the bot's
  languages ("skip", "スキップ", "일시정지", "暫停"), said first, after at most
  two words of whatever became of the bot's name. For play the rest is the
  song, and nothing means carry on. It knows play, pause, resume, skip,
  skipnonmusic, stop and disconnect, nothing misheard, and no simplified
  Chinese: the names are traditional, and the recogniser mostly writes
  simplified.
- **Telling the model the state** (`lib/voice/voiceContext.ts`). With the
  transcript it is sent what is playing and where, the first ten songs in
  the queue, the volume, loop, song suggestions, skipping non-music parts,
  the crossfade and what is mixed in. A queued song's title and channel are
  given when already looked up, or when looking it up takes under 400ms;
  otherwise its link.
- **Answering aloud, and listening for the reply.** The model has two
  commands of its own, each something to say: `speak`, an answer from the
  state ("Three more after this one."), and `request_input`, a question back
  ("Which song?"). Either is said whatever the member chose with
  `/voicefeedback`, since they asked, and written in the chat. After a
  `request_input` the sidecar listens to the same member again without the
  name (`speak` with `listen`, then `Engine::follow_up`): the start chime,
  five seconds to begin, and their reply is read with what was said before.
  A reply that only closes it ("ok", "thank you", "never mind") is
  answered with `[]`: nothing said, nothing listened for.
- **Remembering the last minute** (`lib/voice/voiceMemory.ts`). Every
  request the model reads is kept with what it answered, searches and
  their results included, per member in each guild, for `VOICE_MEMORY_MS`
  (a minute unless set). The next request from them is sent it, whether
  it is the reply to a question or a new "Amhra, …", so it can follow on:
  "a bit louder", "play it" after "who sings bad guy", "no, the other one"
  after a search. Kept by whole exchanges, the latest twelve turns or so.
  The model is told these are done and to act only on the latest; on 8
  pairs of requests ten seconds apart it never redid an earlier one, but
  read "a bit more" after "turn it down to 40" as 50. Someone else's
  requests are not shared.

  Adding the search examples after the others once broke requests for
  several things: following their one object a line, Qwen3 4B put "skip
  this and turn it down to 40" into one object with two `command`s, of
  which only the volume was kept. They come first now.
- **Answering the name.** The moment the spotter hears it, the guild's audio
  thread mixes in a start chime (`assets/sounds/start.wav`, built into the
  binary by `wake_feedback.rs`), over the music or alone if nothing is
  playing, and lowers the music until the command has been transcribed or the wake comes
  to nothing. Wakes are counted, so a second speaker keeps it down, and ten
  seconds is the most one wake can hold it there. When the command has been
  taken down, `end.wav` says so; then `waiting.wav` two seconds on, and
  again a second after each one ends, until the bot answers. The music stays down until it answers,
  by saying something to them or by sending `settle` (twenty seconds at
  most).
- **Seeing what was heard.** `/transcript enabled:true` is each member's own
  choice, kept in `data/userSetting.json` (gitignored). The sidecar reports
  `woke` and `nothingHeard` as well as `utterance`; for those members the bot
  posts "listening…" on the wake and edits in their words and the command's
  answer when the text arrives. The recogniser only transcribes a finished
  window, so there are no partial words to show while they speak.
- **Running it.** A command runs the same slash-command handler as a typed
  one, with an interaction that answers in the channel the player uses, or the
  voice channel's chat, headed with who asked for what
  (`lib/voice/voiceInteraction.ts`). So a voice command can do nothing a typed
  one could not; the skip vote still applies.

**Wake clips.** With `--wake-clips`, each wake saves a second of audio from
before where the name ended plus what had been heard by the time it fired
(about 1.3–1.5s), as 16 kHz WAV, and a line in `clips.tsv` labelling it
`EMHARA`. The bot saves them to `data/recordings/wake-clips` (gitignored).
False wakes land there too, so listen before training on them:
`training/wake/README.md` has the steps.
Each helper's sidecar saves to the same folder with its own
`--wake-clips-max`, counted per process, so with helpers the folder can hold up
to that many times one more than the number of helpers.

**Not measured:**

- Real voices, real microphones and the Opus round-trip. Every number above is
  from clean synthetic audio.
- Music bleeding into someone's microphone.
- Many simultaneous speakers through the live threads; the per-speaker cost
  above is single-threaded.
- The Linux link, which no machine here could do. The Linux build script and
  its archive were checked, and CI's voice-commands job links and tests it.

## Helper bots (`amhra-fleet`)

The main bot plays in one voice channel per server. Helpers are extra bot
accounts that play in other channels of the same server at the same time.

```text
/play in #A ─▶ main bot free? ──yes──▶ main bot plays in #A
                    │ no (busy in #B)
                    ▼
              amhra-fleet ─▶ first free helper joins #A ─▶ its own amhra-sidecar plays
```

- **Who does what.** The main bot keeps every command, queue and message.
  `amhra-fleet` logs each helper in to Discord's gateway (intents `GUILDS` and
  `GUILD_VOICE_STATES`, neither privileged), picks a free one, joins and
  leaves voice, and runs one `amhra-sidecar` per helper for the audio. The bot
  drives a helper with the sidecar's own commands, wrapped in `voice`
  (`src/protocol.rs`, exported to `bindings/fleet.d.ts`).
- **Free** is per server: a helper playing in one server is free in all the
  others. The first free helper in the configured order is sent.
- **Moved means stop.** A helper someone drags to another channel stops and
  leaves, instead of following as the main bot does. Disconnected, it is
  freed too.
- **Which bot a command means.** A command acts on the bot in the caller's
  voice channel: a helper if one sits there, otherwise the main bot
  (`lib/fleet/scope.ts`). Every command works on a helper: each has its own
  queues, mix, radio and schedules, which go when it leaves its channel. With
  the main bot busy in another channel, `/play`, `/join`, `/radio`, `/mix add`
  and `/schedule add` send a free helper to the caller's
  (`lib/voice/callerBot.ts`). Each helper hears voice commands said in its
  own channel, through its own sidecar (same wake word and recogniser).
  `HELPER_WAKE_MODEL` and `HELPER_RECOGNISER_MODEL` (each `pooled` or
  `separate`; defaults separate and pooled) choose which of those models the
  helpers share through one `amhra-sidecar --model-server` that the fleet
  runs, instead of each sidecar loading its own (`voice_commands/pool.rs`).
- **Memory per helper.** With `HELPER_RECOGNISER_MODEL` separate, each
  helper's sidecar loads its own recogniser (about 1–2 GB for Qwen3 or
  Whisper) while its call listens; pooled, one is shared by them all. Each
  still loads its own speech model while it makes a new phrase. Separate,
  plan RAM for the main bot plus one recogniser per helper listening at once. A helper lets its recogniser go after the idle time
  (`VOICE_RECOGNISER_IDLE_MINUTES`, at least 1 minute for helpers even when the
  main bot uses 0), and one in a server with voice commands off never loads it.
- **Tokens** are added on the dashboard's admin Overview and kept in the
  database encrypted (AES-256-GCM) with `HELPER_TOKEN_KEY` from `.env`. They
  never leave the bot again. Without the key, adding one is refused.
- **Inviting.** A bot cannot add another bot. `/addbots` (Manage Server only)
  replies with one invite button per helper not yet in the server; someone
  with Manage Server presses each and chooses Authorize.
- **Needs** the `amhra-sidecar` and `amhra-fleet` binaries (`bun run build:native`).
- **Upgrades.** CI ships `amhra-fleet` with the other binaries. A staged build
  takes over once no helper is playing; a full upgrade waits for helpers like
  any other player, and a maintenance window restarts it with the bot.

Run it by hand (the bot normally starts it):

```bash
cargo run --release -p amhra-fleet -- --sidecar rust/target/release/amhra-sidecar -- --cache-dir cache
```
