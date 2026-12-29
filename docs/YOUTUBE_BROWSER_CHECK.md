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
