# Wake word training has moved

The tools to train the wake word (the fine-tuned spotter, the wake word
classifier, and the tools to review the clips the bot collects) now live in
[irisariuan/amhra-wake](https://github.com/irisariuan/amhra-wake). Clone it
beside this checkout (`../amhra-wake`); it finds the harness, the collected
clips and `models/voice/` here.

An existing workspace moves across with
`mv training/wake/work ../amhra-wake/work`
(before running anything in amhra-wake; work/ must not exist yet).

`keywords.txt` stays here: the bot starts the sidecar with it
(`VOICE_WAKE_KEYWORDS`'s default).
