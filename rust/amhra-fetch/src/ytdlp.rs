//! yt-dlp fallback.
//!
//! The Rust extractor is the primary path, but YouTube changes without warning
//! and a music bot going deaf is worse than a music bot spawning python. When
//! every client profile fails, yt-dlp gets a turn — and the result is indexed
//! exactly like a native download, so playback cannot tell which path served it.
//!
//! yt-dlp is optional: if it is not installed, this simply reports that.

use std::ffi::OsStr;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use amhra_audio::CacheIndexer;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::download::CachePaths;
use crate::guest::{self, Borrowed};
use crate::proxy::{BadProxy, Route};

#[derive(Debug, thiserror::Error)]
pub enum FallbackError {
	#[error("yt-dlp was not found; set YTDLP_PATH if it is installed somewhere unusual")]
	NotInstalled,
	#[error("yt-dlp exited with {code}: {stderr}")]
	Failed {
		code: i32,
		stderr: String,
		/// It asked with kept guest cookies and was refused as a bot. They have
		/// been dropped, so another try goes without them.
		guest_refused: bool,
	},
	/// The same over every way out in `YOUTUBE_PROXIES`; the reasons, joined.
	#[error("{0}")]
	EveryRouteFailed(String),
	#[error(transparent)]
	BadProxy(#[from] BadProxy),
	#[error("i/o: {0}")]
	Io(#[from] std::io::Error),
	#[error("cannot write to {path}: {source}")]
	Cache { path: String, source: std::io::Error },
	/// More than the size limit came through; the download was stopped and
	/// nothing was kept. `bytes` is how much had arrived, so at least the limit.
	#[error("yt-dlp output passed {limit} bytes, the cache limit")]
	TooLarge { bytes: u64, limit: u64 },
}

/// A size limit for the fallback, for a background prefetch only.
///
/// The fallback sees the size only as the bytes land, and playback may already
/// be following the partial file by then. Stopping a download someone is
/// listening to cuts the track off partway, so the limit holds only until
/// `lifted` is set, which happens when a player joins the download. After
/// that the track is fetched to the end and cached like any other.
#[derive(Debug, Clone)]
pub struct FallbackLimit {
	pub bytes: u64,
	pub lifted: Arc<AtomicBool>,
}

#[derive(Debug, Clone, Copy)]
pub struct FallbackSummary {
	pub bytes: u64,
	pub frames: u64,
	pub duration_ms: u32,
	/// False when yt-dlp handed back a container this build cannot demux —
	/// AAC, most often. The audio is cached, but there is no seek index and no
	/// passthrough playback for it.
	pub indexed: bool,
}

/// Where to find yt-dlp.
///
/// `PATH` is whatever launched the bot, which for a service manager or a
/// desktop session is often not the shell's. An explicit override comes first,
/// then `PATH`, then the places package managers actually put it — a fallback
/// that cannot find its binary is not a fallback.
pub(crate) fn ytdlp_command() -> String {
	if let Ok(path) = std::env::var("YTDLP_PATH")
		&& !path.is_empty()
	{
		return path;
	}
	// Use the same PATH installation that the bot updates, including uv tools.
	if let Some(path) = std::env::var_os("PATH")
		&& std::env::split_paths(&path).any(|dir| dir.join("yt-dlp").is_file())
	{
		return "yt-dlp".to_owned();
	}
	const COMMON: [&str; 5] = [
		"/opt/homebrew/bin/yt-dlp",
		"/usr/local/bin/yt-dlp",
		"/usr/bin/yt-dlp",
		"/Library/Frameworks/Python.framework/Versions/Current/bin/yt-dlp",
		"/snap/bin/yt-dlp",
	];
	for candidate in COMMON {
		if std::path::Path::new(candidate).exists() {
			return candidate.to_owned();
		}
	}
	"yt-dlp".to_owned()
}

/// `--js-runtimes` arguments from `YTDLP_JS_RUNTIMES`, one `RUNTIME[:PATH]` a
/// line.
///
/// The bot fills it in. With no JavaScript runtime, yt-dlp asks YouTube only as
/// visionos, which is the client this crate has just been refused as, so the
/// fallback could not succeed where the ladder failed.
fn js_runtime_args(runtimes: &str) -> Vec<&str> {
	runtimes
		.lines()
		.map(str::trim)
		.filter(|runtime| !runtime.is_empty())
		.flat_map(|runtime| ["--js-runtimes", runtime])
		.collect()
}

/// The part of yt-dlp's stderr that says why it failed.
///
/// Warnings come first and can be long, so cutting the text from the front used
/// to report a warning and drop the error itself. Without an `ERROR:` line, the
/// end is kept, as that is the nearest thing to a cause.
fn failure_reason(stderr: &str) -> String {
	const MAX_CHARS: usize = 400;
	let stderr = stderr.trim();
	if guest::is_refusal(stderr) {
		return "YouTube requires sign-in to confirm you’re not a bot. Set or refresh YOUTUBE_COOKIES_FILE for direct downloads.".to_owned();
	}
	let errors: Vec<&str> =
		stderr.lines().map(str::trim).filter(|line| line.starts_with("ERROR:")).collect();
	if !errors.is_empty() {
		return errors.join(" ").chars().take(MAX_CHARS).collect();
	}
	let skip = stderr.chars().count().saturating_sub(MAX_CHARS);
	stderr.chars().skip(skip).collect()
}

/// Download through yt-dlp into the same cache layout the native path uses.
///
/// yt-dlp cannot say how big a track is before sending it, so with a `limit`
/// the output is counted as it arrives: once it passes the limit, and no player
/// has lifted it, yt-dlp is stopped, the partial files are removed, and
/// [`FallbackError::TooLarge`] is returned so the caller can stream the track
/// instead.
pub async fn download(
	url: &str,
	paths: &CachePaths,
	limit: Option<&FallbackLimit>,
) -> Result<FallbackSummary, FallbackError> {
	download_over(&crate::proxy::routes()?, &ytdlp_command(), url, paths, limit).await
}

/// Each route in turn until one works. Only yt-dlp failing moves on to the
/// next; a full disk or a missing yt-dlp would be the same over all of them.
async fn download_over(
	routes: &[Route],
	program: &str,
	url: &str,
	paths: &CachePaths,
	limit: Option<&FallbackLimit>,
) -> Result<FallbackSummary, FallbackError> {
	let mut reasons: Vec<String> = Vec::new();
	for route in routes {
		if !route.reachable().await {
			reasons.push(route.explain("cannot be reached"));
			continue;
		}
		let result = match download_with(route, program, url, paths, limit).await {
			// Its kept guest was refused and is gone now: once more as a new one.
			Err(FallbackError::Failed { guest_refused: true, .. }) => {
				download_with(route, program, url, paths, limit).await
			}
			result => result,
		};
		match result {
			Err(error @ FallbackError::Failed { .. }) => {
				reasons.push(route.explain(&error.to_string()));
			}
			settled => return settled,
		}
	}
	Err(FallbackError::EveryRouteFailed(reasons.join("; ")))
}

fn account(route: &Route) -> Result<Option<Borrowed>, FallbackError> {
	let source = std::env::var_os("YOUTUBE_COOKIES_FILE").unwrap_or_default();
	Borrowed::account(route, Path::new(&source)).map_err(|source| FallbackError::Cache {
		path: "YOUTUBE_COOKIES_FILE".to_owned(),
		source,
	})
}

fn launch(
	route: &Route,
	program: &str,
	url: &str,
	format: &str,
	guest: Option<&Borrowed>,
) -> Result<tokio::process::Child, FallbackError> {
	let runtimes = std::env::var("YTDLP_JS_RUNTIMES").unwrap_or_default();
	let mut args = vec![
		url,
		"--format",
		format,
		"--check-formats",
		"-q",
		"--no-playlist",
		"--force-ipv4",
		"-o",
		"-",
	];
	args.extend(js_runtime_args(&runtimes));
	if guest.is_some_and(Borrowed::is_account) {
		args.extend(["--ignore-config", "--proxy", ""]);
	}

	let child = match Command::new(program)
		.args(args)
		.args(guest.iter().flat_map(|guest| [OsStr::new("--cookies"), guest.copy().as_os_str()]))
		.envs(route.ytdlp_env())
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.kill_on_drop(true)
		.spawn()
	{
		Ok(child) => child,
		Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
			return Err(FallbackError::NotInstalled);
		}
		Err(error) => return Err(error.into()),
	};

	Ok(child)
}

// Drain warnings while reading audio so a full stderr pipe cannot stall playback.
fn drain_errors(child: &mut tokio::process::Child) -> tokio::task::JoinHandle<String> {
	let mut pipe = child.stderr.take().expect("stderr is piped");
	tokio::spawn(async move {
		let mut errors = String::new();
		let _ = pipe.read_to_string(&mut errors).await;
		errors
	})
}

pub(crate) async fn stream(
	route: &Route,
	program: &str,
	url: &str,
	writer: &mut amhra_audio::StreamWriter,
) -> Result<crate::Streamed, crate::StreamError> {
	use crate::StreamError::{Abandoned, Failed};
	// The in-memory reader only accepts WebM Opus. A cached file can use AAC.
	let session = account(route).map_err(|error| Failed(error.to_string()))?;
	let mut child = launch(route, program, url, "bestaudio[ext=webm][acodec=opus]", session.as_ref())
		.map_err(|error| Failed(error.to_string()))?;
	let errors = drain_errors(&mut child);
	let mut stdout = child.stdout.take().expect("stdout is piped");
	let mut buffer = vec![0; 64 * 1024];
	loop {
		let n = stdout.read(&mut buffer).await.map_err(|e| Failed(e.to_string()))?;
		if n == 0 {
			break;
		}
		if !writer.push(&buffer[..n]) {
			return Err(Abandoned);
		}
	}
	let status = child.wait().await.map_err(|e| Failed(e.to_string()))?;
	let stderr = errors.await.unwrap_or_default();
	if !status.success() || writer.sent() == 0 {
		let reason = failure_reason(&route.hide_login(&stderr));
		return Err(Failed(format!("yt-dlp {status}, {} bytes: {reason}", writer.sent())));
	}
	Ok(crate::Streamed {
		title: None,
		bytes: writer.sent(),
		itag: None,
		profile: "yt-dlp".to_owned(),
	})
}

async fn download_with(
	route: &Route,
	program: &str,
	url: &str,
	paths: &CachePaths,
	limit: Option<&FallbackLimit>,
) -> Result<FallbackSummary, FallbackError> {
	let guest = account(route)?.or_else(|| {
		paths.music.parent().map(|dir| Borrowed::new(guest::path(dir, route)))
	});
	let mut child = launch(route, program, url, "251/250/249/bestaudio", guest.as_ref())?;
	let mut stdout = child.stdout.take().expect("stdout is piped");
	let errors = drain_errors(&mut child);

	// The native path creates this; the fallback used to assume it existed and
	// died with a bare "No such file or directory" that named nothing.
	if let Some(parent) = paths.temp_music.parent() {
		tokio::fs::create_dir_all(parent).await.map_err(|error| FallbackError::Cache {
			path: parent.display().to_string(),
			source: error,
		})?;
	}
	let mut file = tokio::fs::File::create(&paths.temp_music).await.map_err(|error| {
		FallbackError::Cache { path: paths.temp_music.display().to_string(), source: error }
	})?;
	let mut indexer = Some(CacheIndexer::create(&paths.temp_index).map_err(|error| {
		std::io::Error::other(format!("index: {error}"))
	})?);

	let mut buffer = vec![0u8; 256 * 1024];
	let mut written = 0u64;
	let mut demux_failed = false;

	loop {
		let read = stdout.read(&mut buffer).await?;
		if read == 0 {
			break;
		}
		use tokio::io::AsyncWriteExt;
		file.write_all(&buffer[..read]).await?;
		written += read as u64;

		if let Some(limit) = limit
			&& written > limit.bytes
			&& !limit.lifted.load(Ordering::SeqCst)
		{
			let _ = child.start_kill();
			let _ = child.wait().await;
			drop(file);
			drop(indexer);
			let _ = tokio::fs::remove_file(&paths.temp_music).await;
			let _ = tokio::fs::remove_file(&paths.temp_index).await;
			return Err(FallbackError::TooLarge { bytes: written, limit: limit.bytes });
		}

		// A non-WebM container is a normal outcome here, not an error: keep the
		// audio, drop the index, let the caller fall back to a decoding path.
		if let Some(active) = indexer.as_mut()
			&& active.feed(&buffer[..read]).is_err()
		{
			indexer = None;
			demux_failed = true;
		}
	}

	let status = child.wait().await?;
	let stderr = errors.await.unwrap_or_default();
	if !status.success() || written == 0 {
		let _ = tokio::fs::remove_file(&paths.temp_music).await;
		let _ = tokio::fs::remove_file(&paths.temp_index).await;
		let guest_refused = guest::is_refusal(&stderr)
			&& guest.is_some_and(|guest| {
				if guest.known {
					guest.forget();
				}
				guest.known
			});
		return Err(FallbackError::Failed {
			guest_refused,
			code: status.code().unwrap_or(-1),
			// Hidden before it is cut short, which could split a login.
			stderr: failure_reason(&route.hide_login(&stderr)),
		});
	}

	if let Some(guest) = &guest {
		guest.keep();
	}

	use tokio::io::AsyncWriteExt;
	file.flush().await?;
	file.sync_data().await?;
	drop(file);

	let summary = match indexer {
		Some(indexer) => indexer.finish().ok(),
		None => None,
	};

	tokio::fs::rename(&paths.temp_music, &paths.music).await?;
	if summary.is_some() {
		tokio::fs::rename(&paths.temp_index, &paths.index).await?;
	} else {
		let _ = tokio::fs::remove_file(&paths.temp_index).await;
	}

	Ok(FallbackSummary {
		bytes: written,
		frames: summary.map_or(0, |summary| summary.frames),
		duration_ms: summary.map_or(0, |summary| summary.duration_ms),
		indexed: summary.is_some() && !demux_failed,
	})
}

/// Whether yt-dlp can be found at all, for a startup log line.
pub async fn available() -> bool {
	Command::new(ytdlp_command())
		.arg("--version")
		.stdin(Stdio::null())
		.stdout(Stdio::null())
		.stderr(Stdio::null())
		.status()
		.await
		.is_ok_and(|status| status.success())
}

/// Build an index for a `.music` file that was cached before indexing existed.
///
/// Returns `false` when the file is not WebM/Opus — the legacy AAC downloads —
/// in which case no index is written and the caller should treat the entry as
/// stale rather than playable by passthrough.
pub async fn backfill_index(music: &Path, index: &Path) -> std::io::Result<bool> {
	let mut file = tokio::fs::File::open(music).await?;
	let temp = index.with_extension("idx.partial");
	let mut indexer = match CacheIndexer::create(&temp) {
		Ok(indexer) => indexer,
		Err(error) => return Err(std::io::Error::other(format!("index: {error}"))),
	};

	let mut buffer = vec![0u8; 256 * 1024];
	loop {
		let read = file.read(&mut buffer).await?;
		if read == 0 {
			break;
		}
		if indexer.feed(&buffer[..read]).is_err() {
			let _ = tokio::fs::remove_file(&temp).await;
			return Ok(false);
		}
	}

	match indexer.finish() {
		Ok(_) => {
			tokio::fs::rename(&temp, index).await?;
			Ok(true)
		}
		Err(_) => {
			let _ = tokio::fs::remove_file(&temp).await;
			Ok(false)
		}
	}
}

#[cfg(all(test, unix))]
mod tests {
	use super::*;

	/// Writing a script while another test forks can leave the write handle
	/// open in that child for an instant, and exec then fails with "text file
	/// busy". Tests that write and run a fake yt-dlp take turns.
	static FAKE_YTDLP: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

	#[test]
	fn the_error_is_reported_and_not_the_warnings_before_it() {
		let warning = format!("WARNING: [youtube] {}", "long ".repeat(200));
		let stderr = format!("{warning}\nERROR: [youtube] abc: Sign in to confirm\n");
		assert_eq!(failure_reason(&stderr), "ERROR: [youtube] abc: Sign in to confirm");

		// No error line, as from a crash: the end of the text, and not too much.
		let crash = format!("{warning}\nKeyError: 'x'");
		let reason = failure_reason(&crash);
		assert!(reason.ends_with("KeyError: 'x'"));
		assert_eq!(reason.chars().count(), 400);
		assert_eq!(failure_reason(""), "");
	}

	#[test]
	fn every_runtime_named_becomes_an_argument() {
		assert!(js_runtime_args("").is_empty());
		assert_eq!(
			js_runtime_args("node:/opt/my node/node\nbun:/usr/bin/bun\n"),
			["--js-runtimes", "node:/opt/my node/node", "--js-runtimes", "bun:/usr/bin/bun"]
		);
	}

	/// A stand-in for yt-dlp that sends `bytes` of output and then hangs, the
	/// way a real download of a long track would keep going.
	fn fake_ytdlp(dir: &Path, bytes: usize) -> String {
		use std::os::unix::fs::PermissionsExt;
		let script = dir.join("fake-yt-dlp");
		std::fs::write(&script, format!("#!/bin/sh\nhead -c {bytes} /dev/zero\nexec sleep 30\n"))
			.unwrap();
		std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
		script.display().to_string()
	}

	fn scratch(name: &str) -> std::path::PathBuf {
		let dir = std::env::temp_dir().join(format!("amhra-ytdlp-{name}-{}", std::process::id()));
		std::fs::create_dir_all(&dir).unwrap();
		dir
	}

	#[tokio::test]
	async fn output_past_the_limit_is_stopped_and_discarded() {
		let _turn = FAKE_YTDLP.lock().await;
		let dir = scratch("limit");
		let program = fake_ytdlp(&dir, 3 * 256 * 1024);
		let paths = CachePaths::new(&dir, "tooBigTrack");

		let started = std::time::Instant::now();
		let limit = FallbackLimit { bytes: 1024, lifted: Arc::new(AtomicBool::new(false)) };
		let error = download_with(&Route::direct(), &program, "https://example.invalid/x", &paths, Some(&limit))
			.await
			.expect_err("the output is over the limit");

		assert!(
			matches!(error, FallbackError::TooLarge { bytes, limit: 1024 } if bytes > 1024),
			"got {error}"
		);
		// The fake hangs after its output; returning promptly means it was killed.
		assert!(started.elapsed() < std::time::Duration::from_secs(20));
		assert!(!paths.temp_music.exists(), "the partial file should be removed");
		assert!(!paths.temp_index.exists());
		assert!(!paths.music.exists(), "nothing should be cached");

		std::fs::remove_dir_all(&dir).ok();
	}

	/// A stand-in for yt-dlp that sends `bytes` of output and exits cleanly.
	fn finite_ytdlp(dir: &Path, bytes: usize) -> String {
		use std::os::unix::fs::PermissionsExt;
		let script = dir.join("finite-yt-dlp");
		std::fs::write(&script, format!("#!/bin/sh\nhead -c {bytes} /dev/zero\n")).unwrap();
		std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
		script.display().to_string()
	}

	#[tokio::test]
	async fn a_stream_needs_audio_and_stops_when_abandoned() {
		let _turn = FAKE_YTDLP.lock().await;
		let dir = scratch("stream");
		let (mut writer, feed) = amhra_audio::stream::channel();
		let route = Route::direct();
		let empty = finite_ytdlp(&dir, 0);
		assert!(stream(&route, &empty, "url", &mut writer).await.is_err());
		assert_eq!(writer.sent(), 0);
		let audio = finite_ytdlp(&dir, 5000);
		drop(feed);
		assert!(matches!(
			stream(&route, &audio, "url", &mut writer).await,
			Err(crate::StreamError::Abandoned)
		));
		std::fs::remove_dir_all(dir).unwrap();
	}

	/// The stand-in works only over the third proxy, and otherwise fails
	/// quoting the address it was given.
	#[tokio::test]
	async fn proxies_are_tried_in_order_until_one_works() {
		use std::os::unix::fs::PermissionsExt;
		let _turn = FAKE_YTDLP.lock().await;
		let dir = scratch("routes");
		// Two proxies that accept connections, and one that nothing listens on.
		let first = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
		let second = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
		let dead = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
		let (first_at, second_at) = (first.local_addr().unwrap(), second.local_addr().unwrap());
		let script = dir.join("proxy-yt-dlp");
		std::fs::write(
			&script,
			format!(
				"#!/bin/sh\ncase \"$https_proxy\" in\n*{second_at}*) head -c 5000 /dev/zero ;;\n*) echo \"ERROR: refused via $https_proxy\" >&2; exit 1 ;;\nesac\n"
			),
		)
		.unwrap();
		std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
		let program = script.display().to_string();
		let paths = CachePaths::new(&dir, "routedTrack");
		let url = "https://example.invalid/x";

		let refused = format!("http://{dead}, http://user:secret@{first_at}");
		let routes = crate::proxy::tests::list(&refused);
		let error = download_over(&routes, &program, url, &paths, None).await.unwrap_err().to_string();
		assert!(error.contains("[proxy 1] cannot be reached"), "{error}");
		assert!(error.contains("[proxy 2] yt-dlp exited with 1: ERROR: refused via http://***@"), "{error}");
		assert!(!error.contains("secret"), "{error}");
		assert!(!paths.music.exists());

		let routes = crate::proxy::tests::list(&format!("{refused}, http://{second_at}"));
		let summary = download_over(&routes, &program, url, &paths, None).await.expect("the third works");
		assert_eq!(summary.bytes, 5000);
		assert!(paths.music.exists());

		std::fs::remove_dir_all(&dir).ok();
	}

	/// Playback follows the partial file, so once a player has joined, the
	/// download must not be stopped and deleted under it.
	#[tokio::test]
	async fn a_lifted_limit_lets_the_download_finish() {
		let _turn = FAKE_YTDLP.lock().await;
		let dir = scratch("lifted");
		let program = finite_ytdlp(&dir, 3 * 256 * 1024);
		let paths = CachePaths::new(&dir, "joinedTrack");

		let limit = FallbackLimit { bytes: 1024, lifted: Arc::new(AtomicBool::new(true)) };
		let summary = download_with(&Route::direct(), &program, "https://example.invalid/x", &paths, Some(&limit))
			.await
			.expect("a joined download runs to the end");

		assert_eq!(summary.bytes, 3 * 256 * 1024);
		assert!(paths.music.exists(), "the whole track should be cached");
		assert!(!paths.temp_music.exists());

		std::fs::remove_dir_all(&dir).ok();
	}
}
