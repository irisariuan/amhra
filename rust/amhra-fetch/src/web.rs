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
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use futures_util::stream::BoxStream;
use serde_json::Value;

use crate::download::DownloadError;
use crate::innertube::Extractor;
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

/// How much of a song one page is asked for, once a page did not give it all.
/// Less than the 60 s it was seen to give, as pieces of 10 s stick out.
const PART_MS: u64 = 50_000;
/// Pages opened at the same time for that.
const AT_ONCE: usize = 4;
/// Parts asked for as fast as they come: about 7 minutes of a song.
const AT_FULL_SPEED: usize = 8;
/// Time between the parts after those. Three times as fast as the song plays,
/// so that a song of an hour does not open 70 pages in a few minutes.
const BETWEEN_PARTS: Duration = Duration::from_secs(15);

/// Say nothing about the steps, for `--quiet`.
pub(crate) static QUIET: AtomicBool = AtomicBool::new(false);

/// Ask over HTTP/2 only, to compare the two.
pub(crate) static WITHOUT_QUIC: AtomicBool = AtomicBool::new(false);

/// Go to the embedded player and not to the video's page, to try it alone.
pub(crate) static EMBED_ONLY: AtomicBool = AtomicBool::new(false);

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
	/// Where it was opened, so that the rest of it is asked for there too.
	pub door: Door,
}

/// Where a browser can meet a video.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Door {
	/// Its own page.
	Page,
	/// The player that other sites put in theirs. Seen to be let in where the
	/// page was refused, and for videos made for kids and some with an age
	/// limit, but not every video allows it.
	Embed,
}

impl Door {
	/// How YouTube numbers the player there.
	fn client(self) -> u64 {
		match self {
			Self::Page => 1,
			Self::Embed => 56,
		}
	}

	/// In the profile's place in results and logs.
	pub(crate) fn name(self) -> &'static str {
		match self {
			Self::Page => "web page",
			Self::Embed => "embedded player",
		}
	}
}

/// The site that shows the embedded player; YouTube wants to hear of one.
const SHOWN_ON: &str = "https://discord.com/";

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
		self.page_after(url, None).await
	}

	/// `before` is the site that led there.
	async fn page_after(&self, url: &str, before: Option<&str>) -> Result<Reply, WebError> {
		let mut request = self
			.client
			.get(url)
			.header("User-Agent", self.user_agent)
			.header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
			.header("Accept-Language", "en-US,en;q=0.9");
		if !self.cookies.is_empty() {
			request = request.header("Cookie", self.cookies);
		}
		if let Some(before) = before {
			request = request.header("Referer", before);
		}
		Ok(self.send(request).await?)
	}

	async fn text(&self, url: &str, before: Option<&str>) -> Result<String, WebError> {
		let reply = self.page_after(url, before).await?;
		if !reply.status.is_success() {
			return Err(WebError::Refused(format!("{} for a page", reply.status)));
		}
		Ok(String::from_utf8_lossy(&reply.body).into_owned())
	}

	/// Over QUIC when that works for this host, and as usual when not.
	pub(crate) async fn send(&self, request: reqwest::RequestBuilder) -> reqwest::Result<Reply> {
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
/// The page is opened at `start_ms`, to the second. That decides which 60 s of
/// the song its audio address gives on some machines, not where the player goes
/// later. `scripts` is where the player's script is kept between songs.
pub(crate) async fn open(
	browser: Browser<'_>,
	door: Door,
	video_id: &str,
	start_ms: u64,
	scripts: Option<&Path>,
) -> Result<Song, WebError> {
	let page = match door {
		Door::Page => {
			say("opening the video's page");
			browser.text(&page_url(video_id, start_ms), None).await?
		}
		Door::Embed => {
			say("opening the embedded player");
			browser.text(&embed_url(video_id, start_ms), Some(SHOWN_ON)).await?
		}
	};
	let mut song = match door {
		Door::Page => Some(song_in(&page)?),
		Door::Embed => None,
	};
	let (version, path) =
		page_script::player_in(&page).ok_or(WebError::Page("the page names no player script"))?;

	let mut answer = None;
	let kept = scripts.and_then(|dir| page_script::kept(dir, version));
	let builds = [format!("/s/player/{version}/{BUILD}"), path.to_owned()];
	for build in kept.is_some().then_some(None).into_iter().chain(builds.iter().map(Some)) {
		let script = match (build, &kept) {
			(None, Some(kept)) => kept.clone(),
			(Some(path), _) => {
				say("getting the player's script");
				let address = format!("https://www.youtube.com{path}");
				let Ok(script) = browser.text(&address, None).await else { continue };
				script
			}
			_ => continue,
		};
		if song.is_none() {
			song = Some(embedded_song(browser, video_id, start_ms, &page, &script).await?);
		}
		let n = song.as_ref().and_then(|song| query(&song.url, "n"));
		let n = n.ok_or(WebError::Page("the audio address has no n"))?;
		answer = page_script::rewrite(script.clone(), n).await;
		if answer.is_some() {
			if build.is_some()
				&& let Some(dir) = scripts
			{
				page_script::keep(dir, version, &script);
			}
			break;
		}
	}
	let (Some(mut song), Some(answer)) = (song, answer) else {
		return Err(WebError::Page("the player script gave no answer for n"));
	};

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

fn page_url(video_id: &str, start_ms: u64) -> String {
	let start = match start_ms / 1000 {
		0 => String::new(),
		seconds => format!("&t={seconds}s"),
	};
	format!("https://www.youtube.com/watch?v={video_id}{start}")
}

fn embed_url(video_id: &str, start_ms: u64) -> String {
	let start = match start_ms / 1000 {
		0 => String::new(),
		seconds => format!("?start={seconds}"),
	};
	format!("https://www.youtube.com/embed/{video_id}{start}")
}

/// The embedded player's page says nothing about the video: its player asks.
async fn embedded_song(
	browser: Browser<'_>,
	video_id: &str,
	start_ms: u64,
	page: &str,
	script: &str,
) -> Result<Song, WebError> {
	let said = |name: &str| {
		let (_, rest) = page.split_once(&format!("\"{name}\":"))?;
		serde_json::Deserializer::from_str(rest).into_iter::<String>().next()?.ok()
	};
	let version = said("clientVersion").ok_or(WebError::Page("the page has no player version"))?;
	let visitor = said("visitorData").ok_or(WebError::Page("the page names no visitor"))?;
	let flags = said("encryptedHostFlags").ok_or(WebError::Page("the page has no host flags"))?;
	let stamp =
		page_script::timestamp(script).ok_or(WebError::Page("the player script has no date"))?;
	let mut ask = serde_json::json!({
		"videoId": video_id,
		"context": {
			"client": {
				"clientName": "WEB_EMBEDDED_PLAYER",
				"clientVersion": version,
				"userAgent": browser.user_agent,
				"visitorData": visitor,
				"hl": "en",
				"gl": "US",
			},
			"thirdParty": {"embedUrl": SHOWN_ON},
		},
		"playbackContext": {"contentPlaybackContext": {
			"html5Preference": "HTML5_PREF_WANTS",
			"signatureTimestamp": stamp,
			"encryptedHostFlags": flags,
		}},
		"contentCheckOk": true,
		"racyCheckOk": true,
	});
	if start_ms >= 1000 {
		ask["startTimeSecs"] = (start_ms / 1000).into();
	}
	let mut request = browser
		.client
		.post("https://www.youtube.com/youtubei/v1/player")
		.header("User-Agent", browser.user_agent)
		.header("Accept-Language", "en-US,en;q=0.9")
		.header("Origin", "https://www.youtube.com")
		.header("Referer", embed_url(video_id, start_ms))
		.header("X-Youtube-Client-Name", Door::Embed.client())
		.header("X-Youtube-Client-Version", &version)
		.header("X-Goog-Visitor-Id", &visitor);
	if !browser.cookies.is_empty() {
		request = request.header("Cookie", browser.cookies);
	}
	let reply = browser.send(request.json(&ask)).await?;
	if !reply.status.is_success() {
		return Err(WebError::Refused(format!("{} for the player", reply.status)));
	}
	let answer = serde_json::from_slice(&reply.body)
		.map_err(|_| WebError::Page("the player's answer makes no sense"))?;
	song_from(&answer, version, Door::Embed)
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
	let client_version = page
		.split_once("\"clientVersion\":\"")
		.and_then(|(_, rest)| rest.split_once('"'))
		.map(|(version, _)| version.to_owned())
		.ok_or(WebError::Page("the page has no player version"))?;
	song_from(&answer, client_version, Door::Page)
}

/// Read the song out of what YouTube answered its player.
fn song_from(answer: &Value, client_version: String, door: Door) -> Result<Song, WebError> {
	let verdict = &answer["playabilityStatus"];
	let status = verdict["status"].as_str().unwrap_or("UNKNOWN");
	if status != "OK" {
		let reason = verdict["reason"].as_str().unwrap_or(status);
		return Err(WebError::Refused(format!("{status} ({reason})")));
	}
	if answer["videoDetails"]["isLive"].as_bool() == Some(true) {
		return Err(WebError::Page("a live video has no file"));
	}

	let format = best_audio(answer).ok_or(WebError::Page("no Opus format"))?;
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

	Ok(Song {
		title: answer["videoDetails"]["title"].as_str().map(str::to_owned),
		itag: itag as u32,
		bytes: number("contentLength").ok_or(WebError::Page("the format has no size"))?,
		duration_ms: number("approxDurationMs").unwrap_or(0) as u32,
		format: id.done(),
		config,
		client_version,
		url,
		door,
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
	/// The last piece held; they count from one. `None` takes any as the first,
	/// for a playback that starts somewhere in the song.
	piece: Option<u64>,
	/// When the first piece that came from this page starts, and its number.
	/// `None` until one has.
	from: Option<(u64, u64)>,
	/// The file's header is held, or not wanted.
	started: bool,
	/// The host's note to itself, handed back with the next request.
	note: Vec<u8>,
	/// More of them, by kind. One holds when an advert break began: without it
	/// the host starts the break over with every request, and no song comes.
	held_notes: Vec<(u64, Vec<u8>)>,
}

/// About 10 s of the song. The file's header is number 0.
#[derive(Debug, PartialEq)]
struct Piece {
	number: u64,
	/// Where in the song it ends, in milliseconds.
	end_ms: u64,
	data: Vec<u8>,
}

/// What one answer brought.
#[derive(Debug, Default)]
struct Answer {
	pieces: Vec<Piece>,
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
	/// At the beginning of the song.
	fn new() -> Self {
		Self { piece: Some(0), ..Self::default() }
	}

	/// A player on a page opened at `start_ms`, which holds nothing yet.
	fn starting_at(start_ms: u64) -> Self {
		Self { end_ms: start_ms, started: true, ..Self::default() }
	}

	fn request(&self, song: &Song) -> Vec<u8> {
		// 40: only audio is wanted.
		let mut request = Message::default()
			.bytes(1, Message::default().number(28, self.end_ms).number(40, 1).done());
		if let Some((start_ms, first)) = self.from {
			let held = Message::default()
				.bytes(1, &song.format)
				.number(2, start_ms)
				.number(3, self.end_ms.saturating_sub(start_ms))
				.number(4, first)
				.number(5, self.piece.unwrap_or(0));
			request = request.bytes(2, &song.format).bytes(3, held.done());
		}
		let player =
			Message::default().number(16, song.door.client()).bytes(17, &song.client_version).bytes(18, "X11");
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
		struct Open {
			id: u64,
			wanted: bool,
			first: bool,
			number: u64,
			start_ms: u64,
			end_ms: u64,
			length: Option<u64>,
			data: Vec<u8>,
		}
		let mut answer = Answer::default();
		let mut open: Vec<Open> = Vec::new();
		for (kind, part) in wire::parts(body)? {
			match kind {
				20 => {
					let head = wire::fields(part)?;
					let number = |field| wire::number(&head, field);
					open.push(Open {
						id: number(1).unwrap_or(0),
						wanted: number(3) == Some(u64::from(song.itag)),
						first: number(8).unwrap_or(0) != 0,
						number: number(9).unwrap_or(0),
						start_ms: number(11).unwrap_or(0),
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
						answer.pieces.push(Piece { number: 0, end_ms: 0, data: piece.data });
					} else if !piece.first
						&& self.started
						&& self.piece.is_none_or(|last| piece.number == last + 1)
					{
						self.from.get_or_insert((piece.start_ms, piece.number));
						self.piece = Some(piece.number);
						self.end_ms = piece.end_ms;
						answer.pieces.push(Piece {
							number: piece.number,
							end_ms: piece.end_ms,
							data: piece.data,
						});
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

/// One page's playback of a song.
struct Stream<'a> {
	browser: Browser<'a>,
	song: Song,
	url: reqwest::Url,
	playback: Playback,
	/// Bytes that came.
	done: u64,
	/// Requests made.
	count: u32,
}

impl<'a> Stream<'a> {
	fn new(browser: Browser<'a>, song: Song, playback: Playback) -> Self {
		let url = song.url.clone();
		Self { browser, song, url, playback, done: 0, count: 0 }
	}

	/// The next pieces, at least one.
	async fn next(&mut self) -> Result<Vec<Piece>, WebError> {
		let song = &self.song;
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
			if !answer.pieces.is_empty() {
				self.done += answer.pieces.iter().map(|piece| piece.data.len() as u64).sum::<u64>();
				return Ok(answer.pieces);
			}
			if answer.reopen {
				return Err(WebError::Refused(format!(
					"the audio host stopped after {} bytes on this page (the song has {}) and asked for a new page (standing: {:?})",
					self.done, song.bytes, answer.standing
				)));
			}
			if answer.wait.is_zero() {
				// Being sent to another host is no sign that the audio stopped.
				empty += u32::from(!moved);
			} else {
				say(&format!("YouTube asks to wait {:.1} s", answer.wait.as_secs_f32()));
			}
			let wait = if moved { answer.wait } else { answer.wait.max(Duration::from_secs(1)) };
			// After some audio another page may have the rest at once.
			// An answer with nothing in it at all is how a page's 60 s end.
			let enough = match self.done {
				0 => EMPTY_ANSWERS,
				_ if body.is_empty() => 1,
				_ => 2,
			};
			if empty >= enough || started.elapsed() + wait > PATIENCE {
				return Err(WebError::Refused(format!(
					"no audio in {} s, after {} bytes on this page, the song has {} (last wait asked for: {:.1} s, standing: {:?}, unknown parts: {:?})",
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

/// The part of the song from `start_ms` to `end_ms`, from a page of its own,
/// or more when one stops short. It can begin a piece early.
async fn part(
	extractor: &Extractor,
	video_id: &str,
	song: &Song,
	start_ms: u64,
	end_ms: u64,
) -> Result<Vec<Piece>, WebError> {
	let mut pieces: Vec<Piece> = Vec::new();
	let mut failed = false;
	loop {
		let from = pieces.last().map_or(start_ms, |last| last.end_ms);
		let held = pieces.len();
		let Err(error) = page_from(extractor, video_id, song, from, end_ms, &mut pieces).await
		else {
			return Ok(pieces);
		};
		// One page that brings nothing can be bad luck, two in a row are not.
		if pieces.len() == held && failed {
			say(&format!("nothing after {} s: {error}", from / 1000));
			// What came is kept: the song can end before the page says it does.
			return if pieces.is_empty() { Err(error) } else { Ok(pieces) };
		}
		failed = pieces.len() == held;
		say(&format!(
			"the page opened at {} s stopped at {} s, trying another: {error}",
			from / 1000,
			pieces.last().map_or(from, |last| last.end_ms) / 1000
		));
	}
}

/// Add what one page gives from `start_ms` on, until `end_ms` is reached.
async fn page_from(
	extractor: &Extractor,
	video_id: &str,
	song: &Song,
	start_ms: u64,
	end_ms: u64,
	pieces: &mut Vec<Piece>,
) -> Result<(), WebError> {
	// To the second, as the page's own player starts.
	let start_ms = start_ms / 1000 * 1000;
	let again = extractor.open_page(song.door, video_id, start_ms).await?;
	if again.format != song.format || again.bytes != song.bytes {
		return Err(WebError::Page("the page opened again has another file"));
	}
	let playback = Playback::starting_at(start_ms);
	let mut stream = Stream::new(extractor.browser(""), again, playback);
	loop {
		let last = pieces.last().map_or(0, |last| last.number);
		pieces.extend(stream.next().await?.into_iter().filter(|piece| piece.number > last));
		if stream.playback.end_ms >= end_ms {
			return Ok(());
		}
	}
}

type Parts<'a> = BoxStream<'a, Result<Vec<Piece>, WebError>>;

/// A song on its way, handed over stretch by stretch with [`Download::next`].
///
/// On some machines the host gives one page only about the first 60 s from
/// where its player starts. The rest is then asked for in parts, some at the
/// same time, each from a page of its own. A song that comes whole from its
/// first page costs no more pages.
pub(crate) struct Download<'a> {
	extractor: &'a Extractor,
	video_id: &'a str,
	song: Song,
	first: Stream<'a>,
	parts: Option<Parts<'a>>,
	/// The last piece handed over, and where the song has got to.
	piece: Option<u64>,
	end_ms: u64,
	done: u64,
	/// What had come when parts were last asked for.
	tried_at: u64,
}

impl<'a> Download<'a> {
	pub(crate) fn new(extractor: &'a Extractor, video_id: &'a str, song: Song) -> Self {
		let first = Stream::new(extractor.browser(""), song.clone(), Playback::new());
		Self {
			extractor,
			video_id,
			song,
			first,
			parts: None,
			piece: None,
			end_ms: 0,
			done: 0,
			tried_at: 0,
		}
	}

	/// The next stretch of the file, or `None` once it is whole.
	pub(crate) async fn next(&mut self) -> Result<Option<Vec<u8>>, WebError> {
		if self.done == 0 {
			say("asking for the audio");
		}
		while self.done != self.song.bytes {
			let came = match &mut self.parts {
				None => self.first.next().await,
				Some(parts) => match parts.next().await {
					Some(came) => came,
					None => Err(WebError::Page("the parts of the song do not reach its end")),
				},
			};
			let error = match came.and_then(|pieces| self.join(pieces)) {
				Ok(audio) if audio.is_empty() => continue,
				Ok(audio) => {
					self.done += audio.len() as u64;
					if self.done > self.song.bytes {
						return Err(WebError::Page("more audio than the page said"));
					}
					return Ok(Some(audio));
				}
				Err(error) => error,
			};
			// Parts see to their own new pages, but the last one can end before
			// a very short last piece. Only while each time brings more.
			if self.done == self.tried_at {
				return Err(error);
			}
			self.tried_at = self.done;
			say(&format!("not all came: {error}"));
			self.ask_for_parts();
		}
		Ok(None)
	}

	/// The audio of the pieces that follow on what came before.
	fn join(&mut self, pieces: Vec<Piece>) -> Result<Vec<u8>, WebError> {
		let mut audio = Vec::new();
		for piece in pieces {
			let next = self.piece.map_or(0, |last| last + 1);
			if piece.number > next {
				// What came before it still counts; the gap shows with the next.
				if audio.is_empty() {
					return Err(WebError::Page("a part of the song is missing"));
				}
				break;
			}
			if piece.number == next {
				self.piece = Some(next);
				self.end_ms = piece.end_ms.max(self.end_ms);
				audio.extend(piece.data);
			}
		}
		Ok(audio)
	}

	fn ask_for_parts(&mut self) {
		let (extractor, video_id) = (self.extractor, self.video_id);
		let song = Arc::new(self.song.clone());
		let parts = parts_from(self.end_ms, u64::from(song.duration_ms));
		let asked = tokio::time::Instant::now();
		say(&format!(
			"the audio stopped at {} s of {}; getting the rest from {} more page(s), up to {AT_ONCE} at once",
			self.end_ms / 1000,
			song.duration_ms / 1000,
			parts.len()
		));
		self.parts = Some(
			futures_util::stream::iter(parts.into_iter().enumerate())
				.map(move |(at, (start, end))| {
					let song = Arc::clone(&song);
					async move {
						tokio::time::sleep_until(asked + time_of(at)).await;
						part(extractor, video_id, &song, start, end).await
					}
				})
				.buffered(AT_ONCE)
				.boxed(),
		);
	}
}

/// How long after the first one a part may be asked for.
fn time_of(part: usize) -> Duration {
	BETWEEN_PARTS * part.saturating_sub(AT_FULL_SPEED - 1) as u32
}

/// Where each part of the rest of a song starts and ends.
fn parts_from(start_ms: u64, length_ms: u64) -> Vec<(u64, u64)> {
	let mut starts: Vec<u64> = (start_ms..length_ms).step_by(PART_MS as usize).collect();
	if starts.is_empty() {
		starts.push(start_ms);
	}
	// The last piece can end a little before the declared length.
	let end = length_ms.saturating_sub(500);
	(0..starts.len())
		.map(|at| (starts[at], starts.get(at + 1).copied().unwrap_or(end)))
		.collect()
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

	fn audio(answer: &Answer) -> Vec<u8> {
		answer.pieces.iter().flat_map(|piece| piece.data.clone()).collect()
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
		let mut playback = Playback::new();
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
		assert_eq!(audio(&answer), b"inione");
		assert_eq!(answer.wait, Duration::from_millis(1500));
		assert_eq!(answer.standing, Some(3));
		assert_eq!((playback.piece, playback.end_ms), (Some(1), 10_000));
		assert_eq!(playback.note, b"note");
		let answer = playback.take(&song, &piece(0, 251, 2, b"two")).unwrap();
		assert_eq!((audio(&answer), playback.end_ms), (b"two".to_vec(), 20_000));
		assert!(playback.take(&song, &body[..body.len() - 1]).is_none());
	}

	#[test]
	fn a_part_starts_in_the_song_and_holds_only_its_own_pieces() {
		let song = song_in(&page("OK", false)).unwrap();
		let asked = |playback: &Playback| {
			let request = playback.request(&song);
			let request = wire::fields(&request).unwrap();
			let state = wire::fields(wire::bytes(&request, 1).unwrap()).unwrap();
			let held = wire::bytes(&request, 3).map(|held| {
				let held = wire::fields(held).unwrap();
				[2, 3, 4, 5].map(|field| wire::number(&held, field).unwrap())
			});
			(wire::number(&state, 28).unwrap(), held)
		};
		let mut playback = Playback::starting_at(60_000);
		assert_eq!(asked(&playback), (60_000, None));
		let body =
			[piece(0, 251, 0, b"ini"), piece(1, 251, 7, b"sev"), piece(2, 251, 8, b"eig")].concat();
		let answer = playback.take(&song, &body).unwrap();
		assert_eq!(audio(&answer), b"seveig", "the header is held already");
		assert_eq!(asked(&playback), (80_000, Some([60_000, 20_000, 7, 8])));
		let last = playback.take(&song, &part(46, b"")).unwrap();
		assert!(last.reopen);
	}

	#[test]
	fn parts_are_joined_once_each_and_a_gap_is_an_error() {
		let song = song_in(&page("OK", false)).unwrap();
		let extractor = Extractor::new(Vec::new()).unwrap();
		let mut download = Download::new(&extractor, "", song);
		let some = |numbers: &[u64]| {
			let piece = |&number: &u64| Piece { number, end_ms: number * 10_000, data: vec![number as u8] };
			numbers.iter().map(piece).collect()
		};
		assert_eq!(download.join(some(&[0, 1, 2])).unwrap(), [0, 1, 2]);
		// A part can begin a piece early, or be cut short.
		assert_eq!(download.join(some(&[2, 3])).unwrap(), [3]);
		assert!(download.join(some(&[1, 2])).unwrap().is_empty());
		assert_eq!(download.end_ms, 30_000);
		assert!(download.join(some(&[5, 6])).is_err());
		assert_eq!(download.join(some(&[4, 6])).unwrap(), [4]);
		assert_eq!(download.join(some(&[5])).unwrap(), [5]);
	}

	#[test]
	fn the_rest_of_a_song_is_cut_into_parts() {
		let minute = [(60_000, 110_000), (110_000, 160_000), (160_000, 210_000), (210_000, 212_981)];
		assert_eq!(parts_from(60_000, 213_481), minute);
		assert_eq!(parts_from(100_001, 100_000), [(100_001, 99_500)]);
	}

	#[test]
	fn a_page_is_opened_where_its_part_starts() {
		assert_eq!(page_url("abc", 0), "https://www.youtube.com/watch?v=abc");
		assert_eq!(page_url("abc", 60_001), "https://www.youtube.com/watch?v=abc&t=60s");
	}

	#[test]
	fn the_embedded_player_starts_and_asks_as_itself() {
		assert_eq!(embed_url("abc", 0), "https://www.youtube.com/embed/abc");
		assert_eq!(embed_url("abc", 60_001), "https://www.youtube.com/embed/abc?start=60");
		let mut song = song_in(&page("OK", false)).unwrap();
		let kind = |song: &Song| {
			let request = Playback::new().request(song);
			let request = wire::fields(&request).unwrap();
			let about = wire::fields(wire::bytes(&request, 19).unwrap()).unwrap();
			let player = wire::fields(wire::bytes(&about, 1).unwrap()).unwrap();
			wire::number(&player, 16)
		};
		assert_eq!(kind(&song), Some(1));
		song.door = Door::Embed;
		assert_eq!(kind(&song), Some(56));
	}

	#[test]
	fn a_long_song_opens_its_later_pages_slowly() {
		let times: Vec<u64> = [0, 7, 8, 9, 70].map(|part| time_of(part).as_secs()).to_vec();
		assert_eq!(times, [0, 0, 15, 30, 945]);
	}

	#[test]
	fn an_advert_note_goes_back_with_every_request() {
		let song = song_in(&page("OK", false)).unwrap();
		let mut playback = Playback::new();
		let update = |note: &str| {
			let note = Message::default().number(1, 5).number(2, 4).bytes(3, note).done();
			[part(57, &note), part(35, &Message::default().number(4, 8800).done())].concat()
		};
		playback.take(&song, &update("old")).unwrap();
		let answer = playback.take(&song, &update("new")).unwrap();
		assert!(answer.pieces.is_empty() && answer.unknown.is_empty());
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
