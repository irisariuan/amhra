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
