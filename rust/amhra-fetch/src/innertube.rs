//! InnerTube player requests and the client-profile ladder.
//!
//! YouTube answers the same `/youtubei/v1/player` call differently depending on
//! which client the request claims to be, and which clients work changes every
//! few months. Rather than encode one client and rebuild when it dies, profiles
//! live in JSON and are tried in order until one returns a playable Opus
//! format. Adding a client is a config edit.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::format::{AudioFormat, best_opus};
use crate::guest;
use crate::account::{self, BrowserSession};
use crate::player_js::Player;
use crate::quic::Quic;
use crate::proxy::Route;
use crate::web::{self, Browser, Door, Song, WebError};

const PLAYER_ENDPOINT: &str = "https://www.youtube.com/youtubei/v1/player";
const DEFAULT_PROFILES: &str = include_str!("profiles.json");
/// Where a visitor id is minted. The home page embeds one in its `ytcfg` blob,
/// and asking for it costs one request per process.
const HOME_PAGE: &str = "https://www.youtube.com/";
/// How long the profiles are asked last, after all of them were refused, and
/// how long over QUIC, after that let them in.
const REFUSAL_LASTS: Duration = Duration::from_secs(6 * 60 * 60);
/// Browser user agent for the home and watch pages.
const MINT_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

#[derive(Debug, thiserror::Error)]
pub enum ExtractError {
	#[error("player JS: {0}")]
	Player(&'static str),
	#[error("http: {0}")]
	Http(#[from] reqwest::Error),
	#[error("http: status {0}")]
	Status(reqwest::StatusCode),
	#[error("an answer that is not JSON")]
	Unreadable,
	#[error(transparent)]
	BadProxy(#[from] crate::proxy::BadProxy),
	#[error("profile file is not valid json: {0}")]
	BadProfiles(#[from] serde_json::Error),
	#[error("no client profile returned a playable Opus format (tried: {0})")]
	NoProfileWorked(String),
	#[error("video is unavailable: {0}")]
	Unplayable(String),
	/// It has no file to download: only yt-dlp can follow it.
	#[error("this is a live broadcast")]
	Live,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
	pub name: String,
	pub client_id: u16,
	pub user_agent: String,
	#[serde(default)]
	pub needs_player_js: bool,
	#[serde(default)]
	pub supports_cookies: bool,
	pub context: Value,
	#[serde(default)]
	pub headers: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
struct ProfileFile {
	profiles: Vec<Profile>,
}

/// Load the ladder, preferring an operator-supplied override.
pub fn load_profiles(override_path: Option<&Path>) -> Result<Vec<Profile>, ExtractError> {
	if let Some(path) = override_path
		&& let Ok(text) = std::fs::read_to_string(path)
	{
		return Ok(serde_json::from_str::<ProfileFile>(&text)?.profiles);
	}
	Ok(serde_json::from_str::<ProfileFile>(DEFAULT_PROFILES)?.profiles)
}

/// What a successful extraction yields.
#[derive(Debug, Clone)]
pub struct Extraction {
	pub video_id: String,
	pub title: Option<String>,
	pub duration_ms: u32,
	pub format: AudioFormat,
	/// Which profile answered, for logs and for pinning next time.
	pub profile: String,
	/// The media request has to look like it came from the same client that
	/// asked for the URL, or the CDN can refuse it.
	pub user_agent: String,
	/// The subtitles the video has.
	pub captions: Vec<CaptionTrack>,
}

/// One set of subtitles: where its text is, and what it is.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct CaptionTrack {
	/// YouTube's name for the track, such as `.en`; `a.en` when made by speech
	/// recognition.
	pub id: String,
	pub language: String,
	/// As YouTube shows it: the language, then what the uploader called it.
	pub name: String,
	pub auto: bool,
	pub url: String,
}

/// The subtitles listed in a player answer.
fn caption_tracks(response: &Value) -> Vec<CaptionTrack> {
	let Some(tracks) = response
		.pointer("/captions/playerCaptionsTracklistRenderer/captionTracks")
		.and_then(Value::as_array)
	else {
		return Vec::new();
	};
	tracks
		.iter()
		.filter_map(|track| {
			let text = |key: &str| track.get(key).and_then(Value::as_str);
			let name = track.get("name").map(|name| {
				match name.get("runs").and_then(Value::as_array) {
					Some(runs) => runs.iter().filter_map(|run| run.get("text")?.as_str()).collect(),
					None => name.get("simpleText").and_then(Value::as_str).unwrap_or_default().to_owned(),
				}
			});
			Some(CaptionTrack {
				id: text("vssId")?.to_owned(),
				language: text("languageCode")?.to_owned(),
				name: name.unwrap_or_default(),
				auto: text("kind") == Some("asr"),
				url: text("baseUrl")?.to_owned(),
			})
		})
		.collect()
}

/// One walk of the ladder: what it found and where to resume.
#[derive(Debug, Clone)]
pub struct Attempt {
	pub extraction: Extraction,
	pub next: usize,
}

/// The client ladder over one [`Route`].
///
/// The downloads use its HTTP client too, so a URL is always fetched from the
/// address it was handed out to, which YouTube insists on.
pub struct Extractor {
	route: Route,
	client: reqwest::Client,
	/// For the page and its audio, and for the profiles once they were refused
	/// without it. `None` with a proxy, as few carry it.
	quic: Option<Quic>,
	/// The profiles are asked over QUIC. Not from the start: a network that
	/// drops it would make every song wait to find that out.
	profiles_over_quic: AtomicBool,
	profiles: Vec<Profile>,
	/// Cookie-capable prefix, set only on a direct client with redirects disabled.
	cookie_profiles: usize,
	/// Who the client profiles ask as.
	guest: Guest,
	/// Who the video's page is opened as. Not the same visitor: one who says to
	/// be a television and then a browser is not one YouTube would believe.
	web_guest: Guest,
}

/// A visitor without an account, and where their cookies are kept.
#[derive(Default)]
struct Guest {
	/// `None` keeps none.
	file: Option<PathBuf>,
	/// Asked for on the first call that needs it, and again when YouTube
	/// refuses the one there is.
	visitor: tokio::sync::Mutex<Option<Arc<Visitor>>>,
}

impl Guest {
	fn kept_in(file: Option<PathBuf>) -> Self {
		Self { file, ..Self::default() }
	}
}

enum Session<'a> {
	Guest(&'a Visitor),
	Browser(&'a BrowserSession),
}

impl Session<'_> {
	fn apply(&self, request: reqwest::RequestBuilder, player: bool) -> reqwest::RequestBuilder {
		match self {
			Self::Browser(session) if player => session.attach(request),
			Self::Browser(session) => session.watch(request),
			Self::Guest(v) if !v.cookies.is_empty() => {
				let Ok(mut cookie) = reqwest::header::HeaderValue::from_str(&v.cookies) else {
					return request;
				};
				cookie.set_sensitive(true);
				request.header(reqwest::header::COOKIE, cookie)
			}
			Self::Guest(_) => request,
		}
	}
}

/// State kept for guests only.
struct Visitor {
	/// `None` when the home page gave none.
	id: Option<String>,
	/// The `Cookie` header that goes with it; may be empty.
	cookies: String,
	/// New cookies, to be kept once YouTube has answered this visitor.
	new: Vec<String>,
	/// YouTube has answered this visitor before.
	known: AtomicBool,
}

impl Extractor {
	/// Connect directly, without persisting guest state.
	pub fn new(profiles: Vec<Profile>) -> Result<Self, ExtractError> {
		Self::via(profiles, Route::direct(), None)
	}

	/// One extractor for each way out in `YOUTUBE_PROXIES`, in order. Each
	/// route's guest cookies are kept in `cache_dir`.
	pub fn for_routes(profiles: &[Profile], cache_dir: &Path) -> Result<Vec<Self>, ExtractError> {
		Self::for_each(profiles, crate::proxy::routes()?, cache_dir)
	}

	/// One extractor for each way out in `proxies`, written like
	/// `YOUTUBE_PROXIES`, in order.
	pub fn for_proxies(
		profiles: &[Profile],
		proxies: &str,
		cache_dir: &Path,
	) -> Result<Vec<Self>, ExtractError> {
		Self::for_each(profiles, crate::proxy::parse(proxies)?, cache_dir)
	}

	fn for_each(
		profiles: &[Profile],
		routes: Vec<Route>,
		cache_dir: &Path,
	) -> Result<Vec<Self>, ExtractError> {
		routes
			.into_iter()
			.map(|route| {
				let guest = guest::path(cache_dir, &route);
				Self::via(profiles.to_vec(), route, Some(guest))
			})
			.collect()
	}

	fn via(
		profiles: Vec<Profile>,
		route: Route,
		guest: Option<PathBuf>,
	) -> Result<Self, ExtractError> {
		// reqwest panics on build without a process-wide provider. Installing
		// over an existing one is a no-op, so a caller's choice wins.
		let _ = rustls::crypto::ring::default_provider().install_default();
		let builder = client_builder();
		let mut profiles = profiles;
		let mut cookie_profiles = 0;
		let builder = if account::configured(&route) {
			profiles.sort_by_key(|p| !p.supports_cookies);
			cookie_profiles = profiles.iter().take_while(|p| p.supports_cookies).count();
			builder.no_proxy().redirect(reqwest::redirect::Policy::none())
		} else {
			builder
		};
		let client = route.apply(builder)?.build()?;
		let web_guest = guest.as_ref().map(|file| file.with_extension("web.txt"));
		let quic = route.is_direct().then(Quic::new).and_then(Result::ok);
		let over_quic = quic.is_some()
			&& guest.as_ref().is_some_and(|file| lately(&file.with_extension("quic")));
		Ok(Self {
			route, client, quic, profiles, cookie_profiles,
			profiles_over_quic: AtomicBool::new(over_quic),
			guest: Guest::kept_in(guest),
			web_guest: Guest::kept_in(web_guest),
		})
	}

	/// Walk the ladder from `start`, returning the first profile that yields a
	/// playable Opus format along with where to resume.
	///
	/// Resumability matters because a URL can be accepted by the player
	/// endpoint and then refused by the CDN — YouTube's bot checks live in both
	/// places. The caller retries from `next` rather than abandoning the native
	/// path on the first 403.
	///
	/// A profile answering `UNPLAYABLE` or `LOGIN_REQUIRED` is a profile
	/// problem, not a video problem, so the ladder keeps going. Only when every
	/// profile agrees does that become the reported error.
	///
	/// Every profile passed over appends its reason to `skipped`, on the error
	/// path as well as the success path — a walk that ends in `Unplayable`
	/// should still be able to say what the profiles before it complained
	/// about, or a stale ladder looks like a dead video in the logs.
	///
	/// When a guest is refused as a bot, the walk is made once more as a new one
	/// and over QUIC: a browser uses it, and one machine was let in only so.
	/// Without QUIC, only for a guest that worked before: what is kept must
	/// never be worse than nothing.
	pub async fn extract_from(
		&self,
		video_id: &str,
		start: usize,
		skipped: &mut Vec<String>,
	) -> Result<Attempt, ExtractError> {
		// Cookie-capable profiles are sorted first on direct connections. Never
		// mint or invalidate a guest because of an exported session response.
		let mut start = start;
		let end = self.cookie_profiles;
		if start < end {
			let result = match BrowserSession::load() {
				Ok(account) => {
					self.walk(Session::Browser(&account), video_id, start..end, skipped).await
				}
				Err(message) => {
					skipped.push(message.to_owned());
					Err(ExtractError::Unplayable(message.to_owned()))
				}
			};
			if result.is_ok() || end == self.profiles.len() {
				return result;
			}
			start = end;
		}
		let visitor = self.visitor(&self.guest).await;
		let range = start..self.profiles.len();
		let result = self.walk(Session::Guest(&visitor), video_id, range.clone(), skipped).await;
		let refused = matches!(&result, Err(ExtractError::Unplayable(reason)) if guest::is_refusal(reason));
		let to_quic = self.quic.is_some()
			&& !web::WITHOUT_QUIC.load(Ordering::Relaxed)
			&& !self.profiles_over_quic.load(Ordering::Relaxed);
		if !refused || !(to_quic || visitor.known.load(Ordering::Relaxed)) {
			return result;
		}
		skipped.push(if to_quic {
			"refused; trying over QUIC as a new guest".to_owned()
		} else {
			"the kept guest cookies were refused; trying new ones".to_owned()
		});
		self.forget(&self.guest, &visitor).await;
		if to_quic {
			self.profiles_over_quic.store(true, Ordering::Relaxed);
		}
		let result = self
			.walk(Session::Guest(&*self.visitor(&self.guest).await), video_id, range, skipped)
			.await;
		if to_quic
			&& result.is_ok()
			&& let (Some(file), Some(quic)) = (&self.guest.file, &self.quic)
			// Not when the new guest was let in over HTTP/2 after all.
			&& quic.works().await
		{
			let _ = guest::write(&file.with_extension("quic"), b"");
		}
		result
	}

	async fn walk(
		&self,
		session: Session<'_>,
		video_id: &str,
		range: std::ops::Range<usize>,
		skipped: &mut Vec<String>,
	) -> Result<Attempt, ExtractError> {
		let mut tried = Vec::new();
		let mut last_reason: Option<String> = None;

		for index in range {
			let profile = &self.profiles[index];
			tried.push(profile.name.as_str());
			let result = self.request_profile(profile, &session, video_id).await;
			let (response, player) = match result {
				Ok(result) => result,
				Err(error) => {
					let reason = format!("{}: {error}", profile.name);
					skipped.push(reason.clone());
					last_reason = Some(reason);
					continue;
				}
			};

			let status = response
				.pointer("/playabilityStatus/status")
				.and_then(Value::as_str)
				.unwrap_or("UNKNOWN");
			if status != "OK" {
				let reason = response
					.pointer("/playabilityStatus/reason")
					.and_then(Value::as_str)
					.unwrap_or(status);
				let mut reason = format!("{}: {status} ({reason})", profile.name);
				// Without a visitor id every client is refused this way, so say
				// so: the clients are then not what needs replacing.
				if status == "LOGIN_REQUIRED" && matches!(session, Session::Guest(v) if v.id.is_none()) {
					reason.push_str(" [no visitor id could be fetched]");
				}
				skipped.push(reason.clone());
				last_reason = Some(reason);
				continue;
			}

			if let Session::Guest(visitor) = session {
				if let Some(file) = self.refusal_file() {
					let _ = std::fs::remove_file(file);
				}
				self.answered(&self.guest, visitor);
			}
			// Its formats look like any other's, but each address gives only the
			// few seconds on air as it is asked.
			if response.pointer("/videoDetails/isLive").and_then(Value::as_bool) == Some(true) {
				return Err(ExtractError::Live);
			}
			let resolved = match player.as_ref() {
				Some(player) => crate::format::resolved_opus(&response, player).await,
				None => best_opus(&response).ok_or("no direct Opus format"),
			};
			let format = match resolved {
				Ok(format) => format,
				Err(error) => {
					let reason = format!("{}: {error}", profile.name);
					skipped.push(reason.clone());
					last_reason = Some(reason);
					continue;
				}
			};

			let duration_ms = response
				.pointer("/videoDetails/lengthSeconds")
				.and_then(Value::as_str)
				.and_then(|seconds| seconds.parse::<u32>().ok())
				.map(|seconds| seconds * 1_000)
				.unwrap_or(format.duration_ms);

			return Ok(Attempt {
				extraction: Extraction {
					video_id: video_id.to_owned(),
					title: response
						.pointer("/videoDetails/title")
						.and_then(Value::as_str)
						.map(str::to_owned),
					duration_ms,
					format,
					profile: profile.name.clone(),
					user_agent: profile.user_agent.clone(),
					captions: caption_tracks(&response),
				},
				next: index + 1,
			});
		}

		// Every profile agreeing on the same refusal means the video really is
		// gone, which is worth distinguishing from "our clients are all stale".
		match last_reason {
			Some(reason)
				if reason.contains("unavailable")
					|| reason.contains("private")
					|| reason.contains("LOGIN_REQUIRED") =>
			{
				Err(ExtractError::Unplayable(reason))
			}
			_ => Err(ExtractError::NoProfileWorked(tried.join(", "))),
		}
	}

	/// Whether every profile was refused as a bot not long ago. Asking them all
	/// again for each song only gives YouTube more to refuse.
	pub(crate) fn refused_lately(&self) -> bool {
		self.refusal_file().is_some_and(|file| lately(&file))
	}

	/// Remember how the profiles fared, from the reasons they gave.
	pub(crate) fn note_refusal(&self, reasons: &[String]) {
		if self.profile_count() > 0
			&& let Some(file) = self.refusal_file()
			&& reasons.last().is_some_and(|reason| guest::is_refusal(reason))
		{
			let _ = guest::write(&file, b"");
		}
	}

	fn refusal_file(&self) -> Option<PathBuf> {
		self.guest.file.as_deref().map(|file| file.with_extension("refused"))
	}

	/// Open the video's page like a signed-out browser, for when every profile
	/// was refused. A guest that is refused is replaced once by a new one.
	pub(crate) async fn open_page(
		&self,
		door: Door,
		video_id: &str,
		start_ms: u64,
	) -> Result<Song, WebError> {
		// Next to the guests, which are in the cache too.
		let scripts = self.guest.file.as_deref().and_then(Path::parent).map(|dir| dir.with_file_name("player"));
		let mut visitor = self.visitor(&self.web_guest).await;
		let mut again = true;
		loop {
			let opened = web::open(self.browser(&visitor.cookies), door, video_id, start_ms, scripts.as_deref()).await;
			match &opened {
				Err(WebError::Refused(reason)) if again && guest::is_refusal(reason) => {
					again = false;
					web::say("YouTube asked this guest to sign in; trying once more as a new one");
					self.forget(&self.web_guest, &visitor).await;
					visitor = self.visitor(&self.web_guest).await;
				}
				Err(_) => return opened,
				Ok(_) => {
					self.answered(&self.web_guest, &visitor);
					return opened;
				}
			}
		}
	}

	/// The browser the page and its audio are asked for as.
	pub(crate) fn browser<'a>(&'a self, cookies: &'a str) -> Browser<'a> {
		Browser { client: &self.client, quic: self.quic.as_ref(), user_agent: MINT_USER_AGENT, cookies }
	}

	/// First profile that works, for callers with no interest in retrying.
	pub async fn extract(&self, video_id: &str) -> Result<Extraction, ExtractError> {
		let mut skipped = Vec::new();
		self.extract_from(video_id, 0, &mut skipped).await.map(|attempt| attempt.extraction)
	}

	pub fn profile_count(&self) -> usize {
		self.profiles.len()
	}

	/// The visitor to ask as: the kept guest, or a new one.
	///
	/// Without a visitor id, an unauthenticated player call from a datacentre
	/// address is answered with `LOGIN_REQUIRED (Sign in to confirm you're not
	/// a bot)` no matter which client it claims to be — every token-free
	/// profile in the ladder fails identically. With one, the same call
	/// succeeds and the media URL it returns is served.
	///
	/// A failed mint is held on to rather than retried: if the home page is
	/// unreachable the player endpoint will not be reachable either, and the
	/// ladder should spend its time on profiles, not on retries.
	async fn visitor(&self, guest: &Guest) -> Arc<Visitor> {
		let mut held = guest.visitor.lock().await;
		if let Some(visitor) = &*held {
			return Arc::clone(visitor);
		}
		let kept = guest.file.as_deref().and_then(guest::load);
		let over_quic = std::ptr::eq(guest, &self.web_guest)
			|| self.profiles_over_quic.load(Ordering::Relaxed);
		let visitor = Arc::new(self.mint(kept, over_quic).await);
		*held = Some(Arc::clone(&visitor));
		visitor
	}

	/// Ask the home page who we are: the `kept` guest again, or a new one
	/// without it or when YouTube no longer knows it.
	async fn mint(&self, mut kept: Option<String>, over_quic: bool) -> Visitor {
		let mut browser = self.browser(kept.as_deref().unwrap_or_default());
		if !over_quic {
			browser.quic = None;
		}
		let mut new = Vec::new();
		let mut id = None;
		if let Ok(reply) = browser.page(HOME_PAGE).await {
			let headers = reply.headers.get_all("set-cookie").iter();
			new = guest::from_response(headers.filter_map(|header| header.to_str().ok()));
			if kept.as_deref().is_some_and(|kept| guest::replaced(kept, &new)) {
				kept = None;
			}
			id = scrape_visitor_data(&String::from_utf8_lossy(&reply.body));
		}
		let known = AtomicBool::new(kept.is_some());
		Visitor { id, cookies: kept.unwrap_or_else(|| new.join("; ")), new, known }
	}

	/// YouTube answered this visitor, so it is worth keeping.
	fn answered(&self, guest: &Guest, visitor: &Visitor) {
		if visitor.known.swap(true, Ordering::Relaxed) {
			return;
		}
		if let Some(file) = &guest.file
			&& !visitor.new.is_empty()
		{
			guest::save(file, &visitor.new);
		}
	}

	async fn forget(&self, guest: &Guest, visitor: &Arc<Visitor>) {
		let mut held = guest.visitor.lock().await;
		// Another download may have replaced it already.
		if held.as_ref().is_some_and(|now| Arc::ptr_eq(now, visitor)) {
			*held = None;
			if let Some(file) = &guest.file {
				guest::drop_guest(file);
			}
		}
	}

	async fn request_profile(
		&self,
		profile: &Profile,
		session: &Session<'_>,
		video_id: &str,
	) -> Result<(Value, Option<Player>), ExtractError> {
		let player = if profile.needs_player_js {
			let watch = self.client
				.get(reqwest::Url::parse_with_params(
					"https://www.youtube.com/watch", [("v", video_id), ("hl", "en")],
				).expect("static watch URL"))
				.header("User-Agent", MINT_USER_AGENT)
				.header("Accept-Language", "en");
			Some(Player::load(&self.client, session.apply(watch, false)).await
				.map_err(ExtractError::Player)?)
		} else {
			None
		};
		// Injected rather than stored in profiles.json: a visitor id is minted
		// per process and expires, so it is not something an operator can pin in
		// a config file. A profile that carries its own is left alone.
		let mut context = profile.context.clone();
		// Prefer the visitor data from this watch page over an older home page.
		let visitor_id = player.as_ref().and_then(|p| p.visitor_id.as_ref()).or(match session {
			Session::Guest(visitor) => visitor.id.as_ref(),
			Session::Browser(_) => None,
		});
		if let (Some(id), Some(client)) = (
			visitor_id,
			context.pointer_mut("/client").and_then(Value::as_object_mut),
		) && !client.contains_key("visitorData")
		{
			client.insert("visitorData".to_owned(), Value::String(id.clone()));
		}

		let mut body = json!({
			"videoId": video_id,
			"context": context,
			"contentCheckOk": true,
			"racyCheckOk": true,
		});

		if let Some(player) = &player {
			body["playbackContext"] = json!({"contentPlaybackContext": {
				"html5Preference": "HTML5_PREF_WANTS", "signatureTimestamp": player.timestamp
			}});
		}
		let mut request = self
			.client
			.post(PLAYER_ENDPOINT)
			.header("Content-Type", "application/json")
			.header("User-Agent", &profile.user_agent)
			.header("X-Youtube-Client-Name", profile.client_id.to_string())
			.header(
				"X-Youtube-Client-Version",
				profile
					.context
					.pointer("/client/clientVersion")
					.and_then(Value::as_str)
					.unwrap_or_default(),
			);
		// The id goes in the header as well as the context; YouTube checks both.
		if let Some(id) = visitor_id {
			request = request.header("X-Goog-Visitor-Id", id);
		}
		request = session.apply(request, true);
		for (name, value) in &profile.headers {
			request = request.header(name.as_str(), value.as_str());
		}

		let mut browser = self.browser("");
		if !self.profiles_over_quic.load(Ordering::Relaxed) {
			browser.quic = None;
		}
		let reply = browser.send(request.json(&body)).await?;
		if !reply.status.is_success() {
			return Err(ExtractError::Status(reply.status));
		}
		let response = serde_json::from_slice(&reply.body).map_err(|_| ExtractError::Unreadable)?;
		Ok((response, player))
	}

	pub(crate) fn route(&self) -> &Route {
		&self.route
	}

	/// The client to download `url` with. One handed out over QUIC may be for
	/// another kind of address (IPv4 or IPv6) than the usual client would pick.
	pub(crate) fn client_for(&self, url: &str) -> reqwest::Client {
		if !self.profiles_over_quic.load(Ordering::Relaxed) {
			return self.client.clone();
		}
		let any: Option<IpAddr> = handed_to(url).map(|to| match to {
			IpAddr::V4(_) => Ipv4Addr::UNSPECIFIED.into(),
			IpAddr::V6(_) => Ipv6Addr::UNSPECIFIED.into(),
		});
		client_builder().local_address(any).build().unwrap_or_else(|_| self.client.clone())
	}
}

fn client_builder() -> reqwest::ClientBuilder {
	reqwest::Client::builder()
		// The player call is small and latency-bound; the download that
		// follows reuses this pool, so keep connections warm.
		.pool_idle_timeout(Duration::from_secs(90))
		.connect_timeout(Duration::from_secs(10))
		.timeout(Duration::from_secs(30))
}

/// Whether `file` was written less than [`REFUSAL_LASTS`] ago.
fn lately(file: &Path) -> bool {
	std::fs::metadata(file)
		.and_then(|about| about.modified())
		.is_ok_and(|then| then.elapsed().is_ok_and(|ago| ago < REFUSAL_LASTS))
}

/// The address a media URL was handed out to.
fn handed_to(url: &str) -> Option<IpAddr> {
	let url = reqwest::Url::parse(url).ok()?;
	url.query_pairs().find(|(name, _)| name == "ip")?.1.parse().ok()
}

/// Pull the visitor id out of the home page's inline config.
///
/// A scan rather than an HTML or JS parse: the value appears as a plain JSON
/// string field in a script blob, and anything more thorough would be parsing
/// megabytes of markup for one base64 field that either matches or does not.
pub(crate) fn scrape_visitor_data(page: &str) -> Option<String> {
	const KEY: &str = "\"visitorData\":\"";
	let start = page.find(KEY)? + KEY.len();
	let value: String = page[start..].chars().take_while(|c| *c != '"').collect();
	// Real ids are ~500 characters of base64; anything tiny is a truncated page
	// or a placeholder, and sending it is worse than sending nothing.
	(value.len() >= 16).then_some(value)
}

/// Pull the eleven-character video id out of whatever the user pasted.
pub fn video_id(input: &str) -> Option<String> {
	fn valid(candidate: &str) -> bool {
		candidate.len() == 11
			&& candidate.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
	}

	let trimmed = input.trim();
	if valid(trimmed) {
		return Some(trimmed.to_owned());
	}

	// Cheap scan rather than a URL parser: every YouTube form puts the id
	// either after `v=` or as the last path segment.
	let without_query = trimmed.split(['?', '&', '#']).next().unwrap_or(trimmed);
	if let Some(index) = trimmed.find("v=") {
		let candidate: String =
			trimmed[index + 2..].chars().take_while(|c| *c != '&' && *c != '#').collect();
		if valid(&candidate) {
			return Some(candidate);
		}
	}
	let last = without_query.rsplit('/').find(|segment| !segment.is_empty())?;
	valid(last).then(|| last.to_owned())
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn captions_are_read_from_a_player_answer() {
		let answer = json!({"captions": {"playerCaptionsTracklistRenderer": {"captionTracks": [
			{"vssId": ".ko", "languageCode": "ko", "name": {"runs": [{"text": "Korean"}]}, "baseUrl": "https://a"},
			{"vssId": "a.en", "languageCode": "en", "kind": "asr", "name": {"simpleText": "English"}, "baseUrl": "https://b"},
			{"vssId": ".xx", "languageCode": "xx"},
		]}}});
		let tracks = caption_tracks(&answer);
		assert_eq!(tracks.len(), 2);
		assert_eq!((tracks[0].name.as_str(), tracks[0].auto), ("Korean", false));
		assert_eq!((tracks[1].id.as_str(), tracks[1].auto), ("a.en", true));
		assert!(caption_tracks(&json!({})).is_empty());
	}

	#[test]
	fn default_profiles_parse() {
		let profiles = load_profiles(None).unwrap();
		assert!(!profiles.is_empty());
		// The ladder is ordered: token-free clients must come first, or every
		// fetch pays a wasted round trip before it succeeds.
		assert_eq!(profiles[0].name, "visionos");
		assert!(!profiles[0].needs_player_js);

		// Every token-free profile has to precede every descrambling one, or a
		// bot check on the first client costs a wasted player-JS round trip
		// before the cheap ones are even tried.
		let first_scrambled =
			profiles.iter().position(|profile| profile.needs_player_js).unwrap_or(profiles.len());
		assert!(profiles[first_scrambled..].iter().all(|profile| profile.needs_player_js));

		// visitorData is minted per process and injected, never pinned in config.
		assert!(
			profiles.iter().all(|p| p.context.pointer("/client/visitorData").is_none()),
			"a pinned visitor id would expire and re-break the ladder"
		);
	}

	#[test]
	fn a_visitor_id_is_scraped_out_of_the_home_page() {
		let page = r#"<script>ytcfg.set({"INNERTUBE_CONTEXT":{"client":{"visitorData":"CgtBQkNERUZHSElKSxi7-abBBjIKCgJVUxIEGgAgYQ%3D%3D","hl":"en"}}});</script>"#;
		let scraped = scrape_visitor_data(page).unwrap();
		assert!(scraped.starts_with("CgtBQkNERUZHSElKSx"));
		assert!(!scraped.contains('"'));

		// A page without one, or with a stub, must yield nothing rather than a
		// value that would be sent and rejected.
		assert_eq!(scrape_visitor_data("<html>no config here</html>"), None);
		assert_eq!(scrape_visitor_data(r#"{"visitorData":"short"}"#), None);
	}

	#[test]
	fn a_refusal_of_every_profile_is_remembered() {
		let dir = std::env::temp_dir().join(format!("amhra-refused-{}", std::process::id()));
		let extractor =
			Extractor::via(load_profiles(None).unwrap(), Route::direct(), Some(dir.join("guests/a.txt")))
				.unwrap();
		assert_eq!(extractor.web_guest.file, Some(dir.join("guests/a.web.txt")));
		extractor.note_refusal(&["ios: 403".to_owned()]);
		assert!(!extractor.refused_lately());
		extractor.note_refusal(&["ios: LOGIN_REQUIRED (Sign in to confirm you’re not a bot)".to_owned()]);
		assert!(extractor.refused_lately());
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn profiles_start_over_quic_only_after_it_let_them_in() {
		let dir = std::env::temp_dir().join(format!("amhra-quic-{}", std::process::id()));
		let made = |route: Route| {
			let guest = Some(dir.join("guests/a.txt"));
			let made = Extractor::via(load_profiles(None).unwrap(), route, guest).unwrap();
			made.profiles_over_quic.into_inner()
		};
		assert!(!made(Route::direct()));
		guest::write(&dir.join("guests/a.quic"), b"").unwrap();
		assert_eq!(made(Route::direct()), Route::direct().is_direct());
		assert!(!made(crate::proxy::parse("http://127.0.0.1:1").unwrap().remove(0)));
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn a_media_url_says_which_address_it_is_for() {
		let to = |url: &str| handed_to(url).map(|to| to.is_ipv6());
		assert_eq!(to("https://a.googlevideo.com/videoplayback?ip=192.0.2.1&n=1"), Some(false));
		assert_eq!(to("https://a.googlevideo.com/videoplayback?ip=2001%3Adb8%3A%3A1"), Some(true));
		assert_eq!(to("https://a.googlevideo.com/videoplayback"), None);
	}

	#[test]
	fn ids_are_pulled_from_every_url_shape() {
		let expected = Some("dQw4w9WgXcQ".to_owned());
		assert_eq!(video_id("dQw4w9WgXcQ"), expected);
		assert_eq!(video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), expected);
		assert_eq!(video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RD"), expected);
		assert_eq!(video_id("https://youtu.be/dQw4w9WgXcQ"), expected);
		assert_eq!(video_id("https://youtu.be/dQw4w9WgXcQ?t=43"), expected);
		assert_eq!(video_id("https://www.youtube.com/shorts/dQw4w9WgXcQ"), expected);
		assert_eq!(video_id("  dQw4w9WgXcQ  "), expected);
	}

	#[test]
	fn non_ids_are_refused() {
		assert_eq!(video_id("https://example.com/"), None);
		assert_eq!(video_id("not an id"), None);
		assert_eq!(video_id("toolongtobeanid123"), None);
		assert_eq!(video_id(""), None);
	}
}
