# Signed-out YouTube request check

Two temporary Chrome profiles opened the public spoken clip `jNQXAC9IVRw`.
The second profile reloaded the same page. The capture sampled up to three
media requests per visit. It recorded selected header names, cookie counts,
request methods and HTTP status codes. No header values, request bodies,
signed URLs or browser sessions were saved.

| Profile | Visit | Request | Selected headers present | Cookies sent | HTTP |
| --- | --- | --- | --- | ---: | ---: |
| A | First | GET watch | Accept-Language | 0 | 200 |
| A | First | POST media | Origin, Referer, Accept-Language | 0 | 200 |
| A | First | GET media (twice) | Origin, Referer, Accept-Language | 0 | 403 |
| B | First | GET watch | Accept-Language | 0 | 200 |
| B | First | POST media | Origin, Referer, Accept-Language | 0 | 200 |
| B | Reload | GET watch | Cookie, Accept-Language | 7 | 200 |
| B | Reload | POST media | Unavailable | Unknown | 200 |

Chrome sent cookies to the watch page on reload. No observed media request
with available header data carried cookies or authorization. The two 403
responses show that matching these headers alone cannot guarantee playback.
The capture did not establish why a particular server was asked to sign in.

The native client keeps watch and player requests in the same session.
It uses ranged GET requests for direct Opus URLs and sends only the YouTube
origin as a referrer to Google Video. The browser's media POST uses a different
request format. The downloader does not replay its payload.

## Who is asked to sign in (2026-12-28)

Measured from a cloud machine, whose address changes between requests, on
`jNQXAC9IVRw`. Every row is a brand-new guest asking for the watch page.

| Visitor | Let through |
| --- | ---: |
| First request ever, straight to the video | 4 of 21 |
| Asks again without the cookies it was given | 2 of 7 |
| Asks again with the cookies it was given | 13 of 14 |
| Opened the home page first, kept its cookies | 18 of 19 |

The refusal is already in the first HTML answer, before any script runs. The
user agent made no clear difference: `curl/8.5.0` did as well as Chrome, and a
headless Chrome that says so passed 7 of 8 times after the home page. The
clients amhra-fetch asks as (visionos and ios) also passed, 23 of 24 times,
once they had the home page's cookies. So this explains refusals of new
guests here, and does not prove what a server that is refused with those
cookies is refused for.

## How the player asks for audio (2026-12-29)

Read from what a signed-out Chrome sent and got while it played a song, then
tried with plain requests. `rust/amhra-fetch/src/web.rs` is built on this.

- The page has one address for all sound and picture,
  `streamingData.serverAbrStreamingUrl`. The player POSTs to it and gets the
  next pieces back, about 20 s of sound at a time.
- A request says where playback is, which format is wanted, which pieces are
  held, and hands back `videoPlaybackUstreamerConfig` from the page. With field
  40 of its state set to 1, only sound comes back.
- The page's `n` is refused with a 403. The value the player's script makes of
  it is accepted.
- No cookies, and nothing from the "are you human" script, were needed. That
  was from a cloud machine; YouTube may ask more of other addresses.
- A 213 s song came whole, byte for byte the declared size, in 1.4 s to 2.4 s.
  That is on a page without adverts.
- A page with adverts makes the host hold the song back, 4 s to 9 s when seen.
  Its first answer is a note (part 57) and how long to wait (part 35, field 4).
  The browser waits, then sends the note back as field 5 of field 19 with every
  request. Without the note each request starts the hold over, and no song comes.
- The host can refuse to go on with part 46, which asks for the page to be
  opened again.
- On a machine that YouTube refuses, real Chrome got 60 s of two songs and no
  more, while others came whole. Why is not proven; the audio formats of a
  song that failed and one that worked are the same.

## QUIC (2026-12-29)

Measured by ariuan on a machine that YouTube refuses, each time as a new guest:

| Client | Watch page over | Verdict |
| --- | --- | --- |
| Light version | HTTP/2 | `LOGIN_REQUIRED` |
| Chrome | HTTP/3 | `OK` |
| Chrome, QUIC turned off | HTTP/2 | `LOGIN_REQUIRED` |
| Chrome | HTTP/3 | `OK` |
| Chrome, QUIC turned off | HTTP/2 | `OK` |

So HTTP/2 is not always refused, and five runs do not prove that HTTP/3 never
is. QUIC may also leave by another address, such as IPv6. The light version now
asks for the home page, the video's page and the audio over QUIC
(`rust/amhra-fetch/src/quic.rs`), and over HTTP/2 when the network drops QUIC or
a proxy is set. `amhra-fetch --no-quic` turns it off, to compare the two.

On that machine the light version then got the page over QUIC 3 of 3 times, and
was asked to sign in 3 of 3 times with `--no-quic`. All three times the audio
stopped after 983679 of 3468904 bytes, about 60 s, where Chrome stopped too, and
a page opened again gave nothing past it. The light version now says the host's
`standing` (part 58) when audio stops; it was 1 in every playback that went well.

## About 60 s for each page (2026-12-29)

On ariuan's machine Chrome, hidden and in a window alike, got `ZtypD4FM61Y` up to
60 s, and no more on that page. Opened again 5 s before that point, a page gave
up to 120 s, the next up to 180 s, and the last the rest. So each page gives about
60 s from where its player starts.

What Chrome sent and got on that machine, for the same song:

| Page | Sound it gave |
| --- | --- |
| opened from the start | 0 to 60 s |
| opened with `&t=55s` | 50 to 120 s |
| opened with `&t=55s`, field 19.2 (a proof of 98 bytes) taken out | 50 to 120 s |
| opened from the start, player moved to 100 s | nothing at 100 s |

So the minute counts from where the **page** is opened, not from where the player
goes, and the proof makes no difference. `standing` was 2 on all of them, also
where sound came, so 2 is no refusal. Past its minute a page gets answers with
nothing in them.

The light version opened its extra pages without `&t=` and then asked for 60 s
and later, like the last row, and got nothing. Once a page stops it now gets the
rest in parts of 50 s, each from a page opened with `&t=` at its start, up to 4
at the same time. After 8 parts there is one each 15 s, so that a long song does
not open dozens of pages in a few minutes.

Since 2026-12-29 what others have written may be used too. It agrees: the same
stop at about 60 s (979,340 bytes) with a proof, without one, and with one from a
real iPhone ([googlevideo #52](https://github.com/LuanRT/googlevideo/issues/52)),
while one project says that a proof its page's script fully trusts lifts it
([starwave #989](https://github.com/fmauNeko/starwave/pull/989)). The `visionos`
client has no such stop
([playlet #937](https://github.com/iBicha/playlet/discussions/937)), and the client
ladder tries it first. It was refused on ariuan's machine, but over HTTP/2 only,
like the page was. Once refused, the ladder now
asks again over QUIC, and starts with it for 6 h when that works.

## The embedded player (2026-12-29)

yt-dlp goes to the player that other sites put in theirs (`web_embedded`) for
videos made for kids, with an age limit, or that ask to sign in. The light version
now goes there when the video's page gives nothing. `/embed/<id>` has the visitor,
the version and `encryptedHostFlags`; its player then asks `/youtubei/v1/player`,
with the date in the player script and the site it is shown on. The request fails
without the flags or that site. The audio is asked for as from the page, as
player 56 instead of 1. Tried from the cloud, each asked for as a new guest:

| Video | Vision Pro | iPhone 20.03 | iPhone 21.26 | Embedded |
| --- | --- | --- | --- | --- |
| `dQw4w9WgXcQ` | whole | whole | no plain link | whole |
| `ZtypD4FM61Y` | link refused | sign in | no plain link | whole |
| `9HDEHj2yzew` | sign in | sign in | sign in | let in, no audio |
| `XqZsoesa55w` (for kids) | not available | sign in | no plain link | whole |
| `HtVdAasjOgU` (age limit) | sign in | sign in | sign in | whole |
| `Tq92D6wQ1mg` (age limit) | sign in | sign in | sign in | not available |

The embedded player gave 60 s from each page here too, and the next minute from
one opened with `?start=`: the real limit, passed. "No audio" is probably this
cloud's fault: its address changes from one request to the next, and the audio is
only for the address that asked.

The iPhone step stays as it is. The newer version gives only the stream the light
version reads, and with a kept guest the old one was let in for kids' videos, which
Vision Pro never is.
