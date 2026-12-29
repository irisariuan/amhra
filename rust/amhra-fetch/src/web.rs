//! Getting a song the way a signed-out browser does, without a browser.
//!
//! A browser opens the home page, then the video's page, and its player asks
//! the audio host for the next few seconds, over and over. This sends those
//! same requests and keeps the audio. It never asks for the adverts, which are
//! separate videos the page's player is told to play first. The audio host
//! still holds the song back for some seconds when the page has adverts.
//!
//! Written from what a real browser was seen to send, see
//! `docs/YOUTUBE_BROWSER_CHECK.md`. Used when every client in the ladder has
//! been refused.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::download::DownloadError;
use crate::page_script;
use crate::quic::{Quic, Reply};
use crate::wire::{self, Message};

/// The build of the player's script that gives its address reader away. The
/// page may name another build of the same version, which rewrites alike.
const BUILD: &str = "player_ias_tcl.vflset/en_US/base.js";
/// Longest time without new audio, waits the host asks for included.
const PATIENCE: Duration = Duration::from_secs(45);
/// Answers in a row that may bring nothing and ask for no wait either.
const EMPTY_ANSWERS: u32 = 5;
/// Longest wait for one page or one answer.
pub(crate) const ANSWER_TIME: Duration = Duration::from_secs(15);
/// How many times each request is tried when the connection fails.
const ATTEMPTS: u32 = 3;

/// Say nothing about the steps, for `--quiet`.
pub(crate) static QUIET: AtomicBool = AtomicBool::new(false);

/// Ask over HTTP/2 only, to compare the two.
pub(crate) static WITHOUT_QUIC: AtomicBool = AtomicBool::new(false);

/// Tell what is being done, so that a long wait can be told from a hang.
pub(crate) fn say(step: &str) {
	if !QUIET.load(Ordering::Relaxed) {
		eprintln!("web page: {step}");
	}
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum WebError {
	/// The page asks for a sign-in or cannot show the video.
	#[error("{0}")]
	Refused(String),
	#[error("{0}")]
	Page(&'static str),
	#[error(transparent)]
	Audio(#[from] DownloadError),
}

impl From<reqwest::Error> for WebError {
	fn from(error: reqwest::Error) -> Self {
		Self::Audio(error.into())
	}
}

/// A song as its page describes it, ready to be asked for.
#[derive(Debug, Clone)]
pub(crate) struct Song {
	pub title: Option<String>,
	pub itag: u32,
	pub bytes: u64,
	pub duration_ms: u32,
	/// Names the audio format in a request.
	format: Vec<u8>,
	/// Handed back to the audio host as it came.
	config: Vec<u8>,
	client_version: String,
	url: reqwest::Url,
}

/// What a request looks like when a browser made it.
#[derive(Clone, Copy)]
pub(crate) struct Browser<'a> {
	pub client: &'a reqwest::Client,
	/// Tried first, where the way out allows it.
	pub quic: Option<&'a Quic>,
	pub user_agent: &'a str,
	/// The `Cookie` header, for youtube.com only.
	pub cookies: &'a str,
}

impl Browser<'_> {
	pub(crate) async fn page(&self, url: &str) -> Result<Reply, WebError> {
		let mut request = self
			.client
			.get(url)
			.header("User-Agent", self.user_agent)
			.header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
			.header("Accept-Language", "en-US,en;q=0.9");
		if !self.cookies.is_empty() {
			request = request.header("Cookie", self.cookies);
		}
		Ok(self.send(request).await?)
	}

	async fn text(&self, url: &str) -> Result<String, WebError> {
		let reply = self.page(url).await?;
		if !reply.status.is_success() {
			return Err(WebError::Refused(format!("{} for a page", reply.status)));
		}
		Ok(String::from_utf8_lossy(&reply.body).into_owned())
	}

	/// Over QUIC when that works for this host, and as usual when not.
	async fn send(&self, request: reqwest::RequestBuilder) -> reqwest::Result<Reply> {
		let request = request.timeout(ANSWER_TIME).build()?;
		if let Some(quic) = self.quic
			&& !WITHOUT_QUIC.load(Ordering::Relaxed)
			&& let Some(same) = same_request(&request)
			&& let Some(reply) = quic.send(&same).await
			// Followed the usual way: they can lead to any host.
			&& !reply.status.is_redirection()
		{
			return Ok(reply);
		}
		let response = self.client.execute(request).await?;
		Ok(Reply {
			status: response.status(),
			headers: response.headers().clone(),
			body: response.bytes().await?,
		})
	}
}

fn same_request(request: &reqwest::Request) -> Option<http::Request<bytes::Bytes>> {
	let body = request.body().and_then(reqwest::Body::as_bytes).unwrap_or_default();
	let mut same = http::Request::builder().method(request.method()).uri(request.url().as_str());
	*same.headers_mut()? = request.headers().clone();
	same = match body.len() {
		0 => same.header("Accept-Encoding", "gzip"),
		length => same.header("Content-Length", length),
	};
	same.body(bytes::Bytes::copy_from_slice(body)).ok()
}

/// Open the video's page and get its audio address ready.
///
/// `scripts` is where the player's script is kept between songs.
pub(crate) async fn open(
	browser: Browser<'_>,
	video_id: &str,
	scripts: Option<&Path>,
) -> Result<Song, WebError> {
	say("opening the video's page");
	let page = browser.text(&format!("https://www.youtube.com/watch?v={video_id}")).await?;
	let mut song = song_in(&page)?;
	let (version, path) =
		page_script::player_in(&page).ok_or(WebError::Page("the page names no player script"))?;
	let n = query(&song.url, "n").ok_or(WebError::Page("the audio address has no n"))?;

	let mut answer = None;
	if let Some(script) = scripts.and_then(|dir| page_script::kept(dir, version)) {
		answer = page_script::rewrite(script, n.clone()).await;
	}
	for path in [format!("/s/player/{version}/{BUILD}"), path.to_owned()] {
		if answer.is_some() {
			break;
		}
		say("getting the player's script");
		let Ok(script) = browser.text(&format!("https://www.youtube.com{path}")).await else {
			continue;
		};
		answer = page_script::rewrite(script.clone(), n.clone()).await;
		if answer.is_some()
			&& let Some(dir) = scripts
		{
			page_script::keep(dir, version, &script);
		}
	}
	let answer = answer.ok_or(WebError::Page("the player script gave no answer for n"))?;

	let query: Vec<(String, String)> = song
		.url
		.query_pairs()
		.map(|(name, value)| {
			let value = if name == "n" { answer.clone() } else { value.into_owned() };
			(name.into_owned(), value)
		})
		.collect();
	song.url
		.query_pairs_mut()
		.clear()
		.extend_pairs(query)
		.append_pair("alr", "yes")
		.append_pair("cpn", &playback_id())
		.append_pair("cver", &song.client_version);
	Ok(song)
}

fn query(url: &reqwest::Url, wanted: &str) -> Option<String> {
	url.query_pairs().find(|(name, _)| name == wanted).map(|(_, value)| value.into_owned())
}

/// Sixteen random characters, new for each playback.
fn playback_id() -> String {
	use std::hash::{BuildHasher, RandomState};
	const LETTERS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
	(0..16)
		.map(|at| LETTERS[RandomState::new().hash_one(at) as usize % LETTERS.len()] as char)
		.collect()
}

/// Read the song out of its page.
fn song_in(page: &str) -> Result<Song, WebError> {
	const ANSWER: &str = "ytInitialPlayerResponse = ";
	let answer = page
		.match_indices(ANSWER)
		.find_map(|(at, _)| {
			let text = &page[at + ANSWER.len()..];
			serde_json::Deserializer::from_str(text).into_iter::<Value>().next()?.ok()
		})
		.filter(Value::is_object)
		.ok_or(WebError::Page("the page has no answer about the video"))?;

	let verdict = &answer["playabilityStatus"];
	let status = verdict["status"].as_str().unwrap_or("UNKNOWN");
	if status != "OK" {
		let reason = verdict["reason"].as_str().unwrap_or(status);
		return Err(WebError::Refused(format!("{status} ({reason})")));
	}
	if answer["videoDetails"]["isLive"].as_bool() == Some(true) {
		return Err(WebError::Page("a live video has no file"));
	}

	let format = best_audio(&answer).ok_or(WebError::Page("no Opus format"))?;
	let number = |name: &str| format[name].as_str()?.parse::<u64>().ok();
	let itag = format["itag"].as_u64().unwrap_or(0);
	let modified = number("lastModified").ok_or(WebError::Page("the format has no version"))?;
	let mut id = Message::default().number(1, itag).number(2, modified);
	if let Some(tags) = format["xtags"].as_str() {
		id = id.bytes(3, tags);
	}

	let url = answer["streamingData"]["serverAbrStreamingUrl"]
		.as_str()
		.and_then(audio_host)
		.ok_or(WebError::Page("the page has no audio address"))?;
	let config = answer
		.pointer("/playerConfig/mediaCommonConfig/mediaUstreamerRequestConfig/videoPlaybackUstreamerConfig")
		.and_then(Value::as_str)
		.and_then(from_base64)
		.ok_or(WebError::Page("the page has no playback config"))?;
	let client_version = page
		.split_once("\"clientVersion\":\"")
		.and_then(|(_, rest)| rest.split_once('"'))
		.map(|(version, _)| version.to_owned())
		.ok_or(WebError::Page("the page has no player version"))?;

	Ok(Song {
		title: answer["videoDetails"]["title"].as_str().map(str::to_owned),
		itag: itag as u32,
		bytes: number("contentLength").ok_or(WebError::Page("the format has no size"))?,
		duration_ms: number("approxDurationMs").unwrap_or(0) as u32,
		format: id.done(),
		config,
		client_version,
		url,
	})
}

/// The best Opus track in the video's own language. Tracks with a changed
/// volume, and dubs, are other formats with the same number.
fn best_audio(answer: &Value) -> Option<&Value> {
	answer["streamingData"]["adaptiveFormats"]
		.as_array()?
		.iter()
		.filter(|format| format["mimeType"].as_str().is_some_and(|kind| kind.contains("opus")))
		.max_by_key(|format| {
			(
				format["audioTrack"]["audioIsDefault"].as_bool().unwrap_or(true),
				format["isDrc"].as_bool() != Some(true),
				format["bitrate"].as_u64().unwrap_or(0),
			)
		})
}

/// `url`, if it is on the host YouTube serves audio from.
fn audio_host(url: &str) -> Option<reqwest::Url> {
	reqwest::Url::parse(url).ok().filter(|url| {
		url.scheme() == "https"
			&& url.host_str().is_some_and(|host| host.ends_with(".googlevideo.com"))
	})
}

fn from_base64(text: &str) -> Option<Vec<u8>> {
	let mut out = Vec::with_capacity(text.len() * 3 / 4);
	let (mut held, mut bits) = (0u32, 0);
	for byte in text.trim_end_matches('=').bytes() {
		let value = match byte {
			b'A'..=b'Z' => byte - b'A',
			b'a'..=b'z' => byte - b'a' + 26,
			b'0'..=b'9' => byte - b'0' + 52,
			b'-' | b'+' => 62,
			b'_' | b'/' => 63,
			_ => return None,
		};
		held = held << 6 | u32::from(value);
		bits += 6;
		if bits >= 8 {
			bits -= 8;
			out.push((held >> bits) as u8);
		}
	}
	Some(out)
}

/// Where a playback has got to.
#[derive(Debug, Default)]
struct Playback {
	/// Audio is held up to here, in milliseconds.
	end_ms: u64,
	/// The last piece held; they count from one.
	piece: u64,
	started: bool,
	/// The host's note to itself, handed back with the next request.
	note: Vec<u8>,
	/// More of them, by kind. One holds when an advert break began: without it
	/// the host starts the break over with every request, and no song comes.
	held_notes: Vec<(u64, Vec<u8>)>,
}

/// What one answer brought.
#[derive(Debug, Default)]
struct Answer {
	audio: Vec<u8>,
	moved_to: Option<reqwest::Url>,
	wait: Duration,
	/// The host wants the page opened again, and gives nothing on this one.
	reopen: bool,
	/// What the host makes of this player: 1 in every playback seen to go well.
	standing: Option<u64>,
	/// Parts not known here, to name when the song stops coming.
	unknown: Vec<u64>,
}

impl Playback {
	fn request(&self, song: &Song) -> Vec<u8> {
		// 40: only audio is wanted.
		let mut request = Message::default()
			.bytes(1, Message::default().number(28, self.end_ms).number(40, 1).done());
		if self.piece > 0 {
			let held = Message::default()
				.bytes(1, &song.format)
				.number(2, 0)
				.number(3, self.end_ms)
				.number(4, 1)
				.number(5, self.piece);
			request = request.bytes(2, &song.format).bytes(3, held.done());
		}
		let player =
			Message::default().number(16, 1).bytes(17, &song.client_version).bytes(18, "X11");
		let mut about = Message::default().bytes(1, player.done());
		if !self.note.is_empty() {
			about = about.bytes(3, &self.note);
		}
		for (kind, note) in &self.held_notes {
			about = about.bytes(5, Message::default().number(1, *kind).bytes(2, note).done());
		}
		request.bytes(5, &song.config).bytes(16, &song.format).bytes(19, about.done()).done()
	}

	/// Take the next pieces out of an answer. A piece out of turn, of another
	/// format or cut short is left, and asked for again.
	fn take(&mut self, song: &Song, body: &[u8]) -> Option<Answer> {
		struct Piece {
			id: u64,
			wanted: bool,
			first: bool,
			number: u64,
			end_ms: u64,
			length: Option<u64>,
			data: Vec<u8>,
		}
		let mut answer = Answer::default();
		let mut open: Vec<Piece> = Vec::new();
		for (kind, part) in wire::parts(body)? {
			match kind {
				20 => {
					let head = wire::fields(part)?;
					let number = |field| wire::number(&head, field);
					open.push(Piece {
						id: number(1).unwrap_or(0),
						wanted: number(3) == Some(u64::from(song.itag)),
						first: number(8).unwrap_or(0) != 0,
						number: number(9).unwrap_or(0),
						end_ms: number(11).unwrap_or(0).saturating_add(number(12).unwrap_or(0)),
						length: number(14),
						data: Vec::new(),
					});
				}
				21 => {
					let (id, data) = part.split_first()?;
					if let Some(piece) = open.iter_mut().find(|piece| piece.id == u64::from(*id)) {
						piece.data.extend_from_slice(data);
					}
				}
				22 => {
					let id = u64::from(*part.first()?);
					let Some(at) = open.iter().position(|piece| piece.id == id) else { continue };
					let piece = open.swap_remove(at);
					let whole = piece.length.is_none_or(|length| length == piece.data.len() as u64);
					if !piece.wanted || !whole {
						continue;
					}
					if piece.first && !self.started {
						self.started = true;
						answer.audio.extend(piece.data);
					} else if !piece.first && self.started && piece.number == self.piece + 1 {
						self.piece = piece.number;
						self.end_ms = piece.end_ms;
						answer.audio.extend(piece.data);
					}
				}
				35 => {
					let next = wire::fields(part)?;
					answer.wait = Duration::from_millis(wire::number(&next, 4).unwrap_or(0));
					if let Some(note) = wire::bytes(&next, 7) {
						self.note = note.to_vec();
					}
				}
				43 => {
					let to = wire::fields(part)?;
					answer.moved_to = wire::bytes(&to, 1)
						.and_then(|url| std::str::from_utf8(url).ok())
						.and_then(audio_host);
				}
				46 => answer.reopen = true,
				57 => {
					let update = wire::fields(part)?;
					if let (Some(kind), Some(note)) =
						(wire::number(&update, 1), wire::bytes(&update, 3))
					{
						self.held_notes.retain(|(held, _)| *held != kind);
						self.held_notes.push((kind, note.to_vec()));
					}
				}
				58 => {
					answer.standing = wire::fields(part).and_then(|part| wire::number(&part, 1));
				}
				42 | 47 | 52 | 53 | 67 => {}
				other => answer.unknown.push(other),
			}
		}
		Some(answer)
	}
}

/// A song on its way, handed over stretch by stretch with [`Stream::next`].
pub(crate) struct Stream<'a> {
	browser: Browser<'a>,
	song: Song,
	url: reqwest::Url,
	playback: Playback,
	done: u64,
	/// What was held when the page was last opened again.
	resumed_at: u64,
	/// Requests made.
	count: u32,
}

impl<'a> Stream<'a> {
	pub(crate) fn new(browser: Browser<'a>, song: Song) -> Self {
		let url = song.url.clone();
		Self { browser, song, url, playback: Playback::default(), done: 0, resumed_at: 0, count: 0 }
	}

	/// Whether opening the page again may bring the rest: only after some audio,
	/// and more of it than the last time.
	pub(crate) fn may_resume(&self) -> bool {
		self.done > self.resumed_at
	}

	/// Carry on from a page opened again, unless it now has another file.
	pub(crate) fn resume(&mut self, song: Song) -> bool {
		if song.format != self.song.format || song.bytes != self.song.bytes {
			return false;
		}
		self.url = song.url.clone();
		self.song = song;
		// The notes were the old page's.
		self.playback.note.clear();
		self.playback.held_notes.clear();
		self.resumed_at = self.done;
		self.count = 0;
		true
	}

	/// The next stretch of the file, or `None` once it is whole.
	pub(crate) async fn next(&mut self) -> Result<Option<Vec<u8>>, WebError> {
		let song = &self.song;
		if self.done == song.bytes {
			return Ok(None);
		}
		if self.count == 0 {
			say("asking for the audio");
		}
		let started = Instant::now();
		let mut empty = 0;
		loop {
			self.count += 1;
			let mut url = self.url.clone();
			url.query_pairs_mut().append_pair("rn", &self.count.to_string());
			let body = ask(self.browser, url, self.playback.request(song), self.done).await?;
			let answer = self
				.playback
				.take(song, &body)
				.ok_or(WebError::Page("an answer that makes no sense"))?;
			let moved = answer.moved_to.is_some();
			if let Some(to) = answer.moved_to {
				self.url = to;
			}
			if !answer.audio.is_empty() {
				self.done += answer.audio.len() as u64;
				if self.done > song.bytes {
					return Err(WebError::Page("more audio than the page said"));
				}
				return Ok(Some(answer.audio));
			}
			if answer.reopen {
				return Err(WebError::Refused(format!(
					"the audio host stopped after {} of {} bytes and asked for a new page (standing: {:?})",
					self.done, song.bytes, answer.standing
				)));
			}
			if answer.wait.is_zero() {
				empty += 1;
			} else {
				say(&format!("YouTube asks to wait {:.1} s", answer.wait.as_secs_f32()));
			}
			let wait = if moved { answer.wait } else { answer.wait.max(Duration::from_secs(1)) };
			if empty == EMPTY_ANSWERS || started.elapsed() + wait > PATIENCE {
				return Err(WebError::Refused(format!(
					"no audio in {} s, after {} of {} bytes (last wait asked for: {:.1} s, standing: {:?}, unknown parts: {:?})",
					started.elapsed().as_secs(),
					self.done,
					song.bytes,
					answer.wait.as_secs_f32(),
					answer.standing,
					answer.unknown
				)));
			}
			tokio::time::sleep(wait).await;
		}
	}
}

/// One request to the audio host. It gets no cookies: they are youtube.com's.
async fn ask(
	browser: Browser<'_>,
	url: reqwest::Url,
	body: Vec<u8>,
	offset: u64,
) -> Result<bytes::Bytes, DownloadError> {
	let mut attempt = 0;
	loop {
		attempt += 1;
		let request = browser
			.client
			.post(url.clone())
			.header("User-Agent", browser.user_agent)
			.header("Accept-Language", "en-US,en;q=0.9")
			.header("Origin", "https://www.youtube.com")
			.header("Referer", "https://www.youtube.com/")
			.body(body.clone());
		let error = match browser.send(request).await {
			Ok(reply) if reply.status.is_success() => return Ok(reply.body),
			// Asking again helps only when the host itself is in trouble.
			Ok(reply) if !reply.status.is_server_error() => {
				return Err(DownloadError::Forbidden { offset, status: reply.status.as_u16() });
			}
			Ok(reply) if attempt == ATTEMPTS => {
				return Err(DownloadError::HostTrouble { offset, status: reply.status.as_u16() });
			}
			Ok(_) => None,
			Err(error) => Some(error),
		};
		if attempt == ATTEMPTS && let Some(source) = error {
			return Err(DownloadError::ChunkFailed { offset, attempts: ATTEMPTS, source });
		}
		tokio::time::sleep(Duration::from_millis(100 << attempt)).await;
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn page(status: &str, live: bool) -> String {
		let answer = serde_json::json!({
			"playabilityStatus": {"status": status, "reason": "Sign in to confirm you’re not a bot"},
			"videoDetails": {"title": "A song", "isLive": live},
			"playerConfig": {"mediaCommonConfig": {"mediaUstreamerRequestConfig":
				{"videoPlaybackUstreamerConfig": "AQL_-w=="}}},
			"streamingData": {
				"serverAbrStreamingUrl": "https://r1---sn-a.googlevideo.com/videoplayback?n=abc",
				"adaptiveFormats": [
					{"itag": 396, "mimeType": "video/mp4", "bitrate": 9_000_000},
					{"itag": 251, "mimeType": "audio/webm; codecs=\"opus\"", "bitrate": 900_000,
						"audioTrack": {"audioIsDefault": false}, "xtags": "dub"},
					{"itag": 251, "mimeType": "audio/webm; codecs=\"opus\"", "bitrate": 140_000,
						"isDrc": true, "xtags": "drc"},
					{"itag": 251, "mimeType": "audio/webm; codecs=\"opus\"", "bitrate": 130_000,
						"lastModified": "17", "contentLength": "9", "approxDurationMs": "30000"},
				],
			},
		});
		format!("x \"clientVersion\":\"2.1\" ytInitialPlayerResponse = null;ytInitialPlayerResponse = {answer};var a")
	}

	fn part(kind: u8, body: &[u8]) -> Vec<u8> {
		[&[kind, body.len() as u8], body].concat()
	}

	fn piece(id: u64, itag: u64, number: u64, data: &[u8]) -> Vec<u8> {
		let head = Message::default().number(1, id).number(3, itag);
		let head = match number {
			0 => head.number(8, 1),
			_ => head.number(9, number).number(11, (number - 1) * 10_000).number(12, 10_000),
		};
		[
			part(20, &head.number(14, 3).done()),
			part(21, &[&[id as u8], data].concat()),
			part(22, &[id as u8]),
		]
		.concat()
	}

	#[test]
	fn the_song_is_read_from_its_page() {
		let song = song_in(&page("OK", false)).unwrap();
		assert_eq!((song.itag, song.bytes, song.duration_ms), (251, 9, 30_000));
		assert_eq!(song.title.as_deref(), Some("A song"));
		assert_eq!(song.client_version, "2.1");
		assert_eq!(song.config, [1, 2, 0xff, 0xfb]);
		// Neither the dub nor the louder copy: those carry tags.
		assert_eq!(song.format, Message::default().number(1, 251).number(2, 17).done());
	}

	#[test]
	fn a_refusal_a_live_video_and_an_empty_page_say_so() {
		let refused = song_in(&page("LOGIN_REQUIRED", false)).unwrap_err().to_string();
		assert!(refused.starts_with("LOGIN_REQUIRED") && crate::guest::is_refusal(&refused));
		assert!(matches!(song_in(&page("OK", true)), Err(WebError::Page(_))));
		assert!(matches!(song_in("<html></html>"), Err(WebError::Page(_))));
	}

	#[test]
	fn pieces_are_taken_once_and_in_turn() {
		let song = song_in(&page("OK", false)).unwrap();
		let mut playback = Playback::default();
		let body = [
			piece(0, 251, 0, b"ini"),
			piece(1, 251, 1, b"one"),
			piece(2, 396, 2, b"vid"),
			piece(3, 251, 3, b"far"),
			piece(4, 251, 1, b"one"),
			piece(5, 251, 2, b"tw"),
			part(35, &Message::default().number(4, 1500).bytes(7, b"note").done()),
			part(58, &Message::default().number(1, 3).done()),
		]
		.concat();
		let answer = playback.take(&song, &body).unwrap();
		assert_eq!(answer.audio, b"inione");
		assert_eq!(answer.wait, Duration::from_millis(1500));
		assert_eq!(answer.standing, Some(3));
		assert_eq!((playback.piece, playback.end_ms), (1, 10_000));
		assert_eq!(playback.note, b"note");
		let answer = playback.take(&song, &piece(0, 251, 2, b"two")).unwrap();
		assert_eq!((answer.audio.as_slice(), playback.end_ms), (&b"two"[..], 20_000));
		assert!(playback.take(&song, &body[..body.len() - 1]).is_none());
	}

	#[test]
	fn a_page_opened_again_carries_on_where_the_audio_stopped() {
		let song = song_in(&page("OK", false)).unwrap();
		let client = reqwest::Client::new();
		let browser = Browser { client: &client, quic: None, user_agent: "", cookies: "" };
		let mut stream = Stream::new(browser, song.clone());
		assert!(!stream.may_resume(), "nothing came, so the same page would not help");
		let body = [piece(0, 251, 0, b"ini"), piece(1, 251, 1, b"one"), part(46, b"")].concat();
		let answer = stream.playback.take(&song, &body).unwrap();
		assert!(answer.reopen);
		stream.done = answer.audio.len() as u64;
		stream.playback.note = b"old".to_vec();
		assert!(stream.may_resume() && stream.resume(song.clone()));
		assert_eq!((stream.playback.piece, stream.playback.end_ms), (1, 10_000));
		assert!(stream.playback.note.is_empty());
		assert!(!stream.may_resume(), "the new page has brought nothing yet");
		assert!(!stream.resume(Song { bytes: 10, ..song }), "another file cannot be joined on");
	}

	#[test]
	fn an_advert_note_goes_back_with_every_request() {
		let song = song_in(&page("OK", false)).unwrap();
		let mut playback = Playback::default();
		let update = |note: &str| {
			let note = Message::default().number(1, 5).number(2, 4).bytes(3, note).done();
			[part(57, &note), part(35, &Message::default().number(4, 8800).done())].concat()
		};
		playback.take(&song, &update("old")).unwrap();
		let answer = playback.take(&song, &update("new")).unwrap();
		assert!(answer.audio.is_empty() && answer.unknown.is_empty());
		assert_eq!(answer.wait, Duration::from_millis(8800));
		let request = playback.request(&song);
		let request = wire::fields(&request).unwrap();
		let about = wire::fields(wire::bytes(&request, 19).unwrap()).unwrap();
		let notes: Vec<_> = about.iter().filter(|(field, _)| *field == 5).collect();
		let held = Message::default().number(1, 5).bytes(2, "new").done();
		assert_eq!(notes, [&(5, wire::Field::Bytes(&held))]);
	}

	#[test]
	fn only_the_audio_host_is_followed() {
		let song = song_in(&page("OK", false)).unwrap();
		let moved = |url: &str| {
			let body = part(43, &Message::default().bytes(1, url).done());
			Playback::default().take(&song, &body).unwrap().moved_to
		};
		assert!(moved("https://r2.googlevideo.com/videoplayback?n=1").is_some());
		assert!(moved("https://googlevideo.com.example.org/").is_none());
		assert!(moved("http://r2.googlevideo.com/").is_none());
	}

	#[test]
	fn a_playback_id_is_new_each_time() {
		assert_eq!(playback_id().len(), 16);
		assert_ne!(playback_id(), playback_id());
	}
}
