//! YouTube audio fetching: extract a direct Opus URL, then pull it into the
//! cache as an indexed, passthrough-ready file.

pub mod download;
pub mod format;
mod account;
mod guest;
mod page_script;
mod player_js;
mod quic;
mod web;
mod wire;
pub mod innertube;
pub mod proxy;
pub mod ytdlp;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use download::{CachePaths, DownloadOptions};
pub use innertube::Extractor;

/// Never use QUIC, to compare it with HTTP/2.
pub fn without_quic() {
	web::WITHOUT_QUIC.store(true, std::sync::atomic::Ordering::Relaxed);
}

/// Leave the video's page out, to try the embedded player alone.
pub fn embed_only() {
	web::EMBED_ONLY.store(true, std::sync::atomic::Ordering::Relaxed);
}

/// Leave out the lines on stderr that say what is being done.
pub fn quiet() {
	web::QUIET.store(true, std::sync::atomic::Ordering::Relaxed);
}

/// Which path produced a cache entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
	/// Already on disk.
	Cache,
	/// Native extractor plus ranged download.
	InnerTube,
	/// yt-dlp subprocess.
	YtDlp,
}

impl Source {
	pub const fn as_str(self) -> &'static str {
		match self {
			Self::Cache => "cache",
			Self::InnerTube => "innertube",
			Self::YtDlp => "yt-dlp",
		}
	}
}

#[derive(Debug, Clone)]
pub struct FetchResult {
	pub video_id: String,
	pub title: Option<String>,
	pub path: PathBuf,
	pub index_path: Option<PathBuf>,
	pub bytes: u64,
	pub frames: u64,
	pub duration_ms: u32,
	pub itag: Option<u32>,
	pub source: Source,
	pub profile: Option<String>,
	pub elapsed_ms: u64,
	/// Why the native path was not used, when it was not.
	pub fallback_reason: Option<String>,
}

#[derive(Debug, Clone)]
pub struct FetchOptions {
	pub cache_dir: PathBuf,
	pub profiles: Option<PathBuf>,
	pub download: DownloadOptions,
	pub allow_fallback: bool,
	/// Re-download even when the cache already has the track.
	pub force: bool,
	/// Refuse to cache a track larger than this many bytes. The size is read
	/// from the chosen format before anything is downloaded, and the fetch
	/// ends with [`FetchError::TooLarge`] so the caller can stream it instead.
	/// A track already on disk is still served whatever its size. The yt-dlp
	/// fallback cannot tell the size up front, so it applies the limit only to
	/// a [`FetchOptions::background`] fetch, see there.
	pub max_bytes: Option<u64>,
	/// Set for a queue-ahead prefetch nobody is playing yet; the flag inside is
	/// raised when a player joins it. Only while the flag is down does the
	/// yt-dlp fallback count bytes against `max_bytes` and stop once they pass
	/// it, with [`FetchError::TooLarge`]. A player follows the partial file, so
	/// a fetch for playback, or a background one a player has joined, is never
	/// stopped there: it runs to the end and is cached.
	pub background: Option<Arc<AtomicBool>>,
}

#[derive(Debug, thiserror::Error)]
pub enum FetchError {
	#[error("not a YouTube video: {0}")]
	BadInput(String),
	#[error(transparent)]
	Extract(#[from] innertube::ExtractError),
	#[error(transparent)]
	Download(#[from] download::DownloadError),
	#[error("native extraction failed ({native}), and yt-dlp fallback failed: {fallback}")]
	BothPathsFailed { native: String, fallback: String },
	#[error("i/o: {0}")]
	Io(#[from] std::io::Error),
	/// Over [`FetchOptions::max_bytes`]; nothing was kept. From the yt-dlp
	/// fallback, `bytes` is how much arrived before it was stopped.
	#[error("track is {bytes} bytes, over the {limit} byte cache limit")]
	TooLarge { bytes: u64, limit: u64 },
	/// It never ends, so it can only be streamed ([`stream`]).
	#[error("a live broadcast cannot be downloaded, only streamed")]
	Live,
}

/// The subtitles a video has, from the first client profile that is let in.
///
/// Nothing is downloaded. The video's page is not tried when all profiles are
/// refused: the subtitles it lists are only given to a player that passed
/// YouTube's check.
pub async fn captions(
	input: &str,
	options: &FetchOptions,
) -> Result<Vec<innertube::CaptionTrack>, String> {
	let video_id = innertube::video_id(input).ok_or_else(|| format!("not a YouTube video: {input}"))?;
	let extractors = innertube::load_profiles(options.profiles.as_deref())
		.and_then(|profiles| Extractor::for_routes(&profiles, &options.cache_dir))
		.map_err(|error| error.to_string())?;
	let mut reasons = Vec::new();
	for extractor in &extractors {
		// Asking again after a refusal only gives YouTube more to refuse.
		if extractor.refused_lately() {
			reasons.push("refused lately; not asked again".to_owned());
			continue;
		}
		let mut refusals = Vec::new();
		match extractor.extract_from(&video_id, 0, &mut refusals).await {
			Ok(attempt) => return Ok(attempt.extraction.captions),
			Err(error) => {
				extractor.note_refusal(&refusals);
				reasons.append(&mut refusals);
				reasons.push(error.to_string());
			}
		}
	}
	Err(reasons.join("; "))
}

/// Fetch a track into the cache, returning where it landed.
pub async fn fetch(
	input: &str,
	options: &FetchOptions,
	mut on_progress: impl FnMut(u64, u64),
) -> Result<FetchResult, FetchError> {
	let started = std::time::Instant::now();
	let video_id =
		innertube::video_id(input).ok_or_else(|| FetchError::BadInput(input.to_owned()))?;
	let paths = CachePaths::new(&options.cache_dir, &video_id);
	let url = format!("https://www.youtube.com/watch?v={video_id}");

	if !options.force
		&& let Some(hit) = cache_hit(&video_id, &paths).await?
	{
		return Ok(FetchResult { elapsed_ms: started.elapsed().as_millis() as u64, ..hit });
	}

	// Held until this function returns, across the native path and the
	// fallback alike, so only one process writes `<id>.temp.music` at a time.
	let (_claim, waited) = claim(&options.cache_dir, &video_id).await?;
	// Whoever held the claim was downloading this very track. What they left is
	// as fresh as anything we could fetch, so even `--force` takes it.
	if waited && let Some(hit) = cache_hit(&video_id, &paths).await? {
		return Ok(FetchResult { elapsed_ms: started.elapsed().as_millis() as u64, ..hit });
	}

	let native = match native_fetch(&video_id, &paths, options, &mut on_progress).await {
		Ok(mut result) => {
			result.elapsed_ms = started.elapsed().as_millis() as u64;
			return Ok(result);
		}
		// Known to be too big: the fallback would only download it anyway.
		Err(NativeFailure::TooLarge { bytes, limit }) => {
			return Err(FetchError::TooLarge { bytes, limit });
		}
		Err(NativeFailure::Live) => return Err(FetchError::Live),
		Err(NativeFailure::Failed(reason)) => reason,
	};

	if !options.allow_fallback {
		return Err(FetchError::BothPathsFailed {
			native,
			fallback: "disabled by --no-fallback".to_owned(),
		});
	}

	let limit = match (&options.background, options.max_bytes) {
		(Some(joined), Some(bytes)) => {
			Some(ytdlp::FallbackLimit { bytes, lifted: Arc::clone(joined) })
		}
		_ => None,
	};
	if !web::QUIET.load(std::sync::atomic::Ordering::Relaxed) {
		eprintln!("yt-dlp: trying it instead");
	}
	match ytdlp::download(&url, &paths, limit.as_ref()).await {
		Ok(summary) => Ok(FetchResult {
			video_id,
			title: None,
			path: paths.music,
			index_path: summary.indexed.then_some(paths.index),
			bytes: summary.bytes,
			frames: summary.frames,
			duration_ms: summary.duration_ms,
			itag: None,
			source: Source::YtDlp,
			profile: None,
			elapsed_ms: started.elapsed().as_millis() as u64,
			fallback_reason: Some(native),
		}),
		// Same outcome as the native size check, so the bot streams it instead.
		Err(ytdlp::FallbackError::TooLarge { bytes, limit }) => {
			Err(FetchError::TooLarge { bytes, limit })
		}
		Err(error) => {
			Err(FetchError::BothPathsFailed { native, fallback: error.to_string() })
		}
	}
}

/// The native path, over each way out in `YOUTUBE_PROXIES` until one works.
///
/// Any failure moves on to the next, not only a bot check: a refusal over the
/// country or the request rate depends on the address as well.
async fn native_fetch(
	video_id: &str,
	paths: &CachePaths,
	options: &FetchOptions,
	on_progress: &mut impl FnMut(u64, u64),
) -> Result<FetchResult, NativeFailure> {
	let extractors = innertube::load_profiles(options.profiles.as_deref())
		.and_then(|profiles| Extractor::for_routes(&profiles, &options.cache_dir))
		.map_err(|e| NativeFailure::Failed(e.to_string()))?;

	let mut reasons: Vec<String> = Vec::new();
	for extractor in &extractors {
		let route = extractor.route();
		if !route.reachable().await {
			reasons.push(route.explain("cannot be reached"));
			continue;
		}
		match native_fetch_via(extractor, video_id, paths, options, on_progress).await {
			Err(NativeFailure::Failed(reason)) => reasons.push(route.explain(&reason)),
			settled => return settled,
		}
	}
	Err(NativeFailure::Failed(reasons.join("; ")))
}

/// Walk the profile ladder over one route, downloading from the first profile
/// whose URL the CDN actually serves.
///
/// A URL can pass the player endpoint and still be refused by the media host —
/// YouTube runs bot checks in both places — so a rejected download resumes the
/// ladder at the next profile instead of surrendering to yt-dlp. Errors are
/// returned as one joined string because the caller only needs to explain, in a
/// log line, why the fallback ran.
async fn native_fetch_via(
	extractor: &Extractor,
	video_id: &str,
	paths: &CachePaths,
	options: &FetchOptions,
	on_progress: &mut impl FnMut(u64, u64),
) -> Result<FetchResult, NativeFailure> {
	let mut reasons: Vec<String> = Vec::new();
	let mut next = 0usize;

	// Not the profiles again right after they were all refused as a bot: each
	// refusal is one more reason for YouTube to refuse the page as well.
	let page_first = extractor.refused_lately();
	if page_first {
		match web_fetch(extractor, video_id, paths, options.max_bytes, on_progress).await {
			Err(NativeFailure::Failed(reason)) => reasons.push(reason),
			settled => return settled,
		}
	}

	while next < extractor.profile_count() {
		let attempt = match extractor.extract_from(video_id, next, &mut reasons).await {
			Ok(found) => found,
			Err(innertube::ExtractError::Live) => return Err(NativeFailure::Live),
			Err(error) => {
				// The walk already recorded each profile's own refusal. Only the
				// conclusion drawn from them is new, and `Unplayable` just quotes
				// the last one back, so keep it out of the log twice.
				let text = error.to_string();
				if !reasons.last().is_some_and(|last| text.ends_with(last.as_str())) {
					reasons.push(text);
				}
				break;
			}
		};
		next = attempt.next;
		let extraction = attempt.extraction;

		match download::download(
			&extractor.client_for(&extraction.format.url),
			&extraction.format,
			&extraction.user_agent,
			paths,
			options.download,
			// The size limit is enforced inside the download, against the same
			// size (declared, or probed when not) that it fetches by, and before
			// any of the file is fetched. A failed probe fails the download.
			options.max_bytes,
			&mut *on_progress,
		)
		.await
		{
			Ok(summary) => {
				return Ok(FetchResult {
					video_id: video_id.to_owned(),
					title: extraction.title,
					path: paths.music.clone(),
					index_path: Some(paths.index.clone()),
					bytes: summary.bytes,
					frames: summary.frames,
					duration_ms: if summary.duration_ms > 0 {
						summary.duration_ms
					} else {
						extraction.duration_ms
					},
					itag: Some(extraction.format.itag),
					source: Source::InnerTube,
					profile: Some(extraction.profile),
					elapsed_ms: 0,
					fallback_reason: None,
				});
			}
			Err(download::DownloadError::TooLarge { bytes, limit }) => {
				return Err(NativeFailure::TooLarge { bytes, limit });
			}
			Err(error) => reasons.push(format!("{}: {error}", extraction.profile)),
		}
	}

	extractor.note_refusal(&reasons);

	if !page_first {
		match web_fetch(extractor, video_id, paths, options.max_bytes, on_progress).await {
			Err(NativeFailure::Failed(reason)) => reasons.push(reason),
			settled => return settled,
		}
	}

	Err(NativeFailure::Failed(if reasons.is_empty() {
		"no client profile was usable".to_owned()
	} else {
		reasons.join("; ")
	}))
}

/// The light copy of a browser, once no profile is left: the video's page, and
/// the embedded player when that gives nothing.
async fn web_fetch(
	extractor: &Extractor,
	video_id: &str,
	paths: &CachePaths,
	max_bytes: Option<u64>,
	on_progress: &mut impl FnMut(u64, u64),
) -> Result<FetchResult, NativeFailure> {
	let mut reasons = Vec::new();
	for &door in doors() {
		match web_fetch_at(door, extractor, video_id, paths, max_bytes, on_progress).await {
			Err(NativeFailure::Failed(reason)) => {
				reasons.push(format!("{}: {reason}", door.name()));
			}
			settled => return settled,
		}
	}
	Err(NativeFailure::Failed(reasons.join("; ")))
}

fn doors() -> &'static [web::Door] {
	if web::EMBED_ONLY.load(std::sync::atomic::Ordering::Relaxed) {
		return &[web::Door::Embed];
	}
	&[web::Door::Page, web::Door::Embed]
}

async fn web_fetch_at(
	door: web::Door,
	extractor: &Extractor,
	video_id: &str,
	paths: &CachePaths,
	max_bytes: Option<u64>,
	on_progress: &mut impl FnMut(u64, u64),
) -> Result<FetchResult, NativeFailure> {
	let failed = |error: &dyn std::fmt::Display| NativeFailure::Failed(error.to_string());
	let song = extractor.open_page(door, video_id, 0).await.map_err(|error| failed(&error))?;
	if let Some(limit) = max_bytes
		&& song.bytes > limit
	{
		return Err(NativeFailure::TooLarge { bytes: song.bytes, limit });
	}

	let saved = async {
		let mut cache = download::CacheWriter::create(paths).await?;
		let mut stream = web::Download::new(extractor, video_id, song.clone());
		while let Some(audio) = stream.next().await? {
			cache.write(&audio).await?;
			on_progress(cache.written, song.bytes);
		}
		Ok::<_, web::WebError>(cache.publish(paths, song.duration_ms).await?)
	};
	let summary = match saved.await {
		Ok(summary) => summary,
		Err(error) => {
			paths.discard_temps().await;
			return Err(failed(&error));
		}
	};
	Ok(FetchResult {
		video_id: video_id.to_owned(),
		title: song.title,
		path: paths.music.clone(),
		index_path: Some(paths.index.clone()),
		bytes: summary.bytes,
		frames: summary.frames,
		duration_ms: summary.duration_ms,
		itag: Some(song.itag),
		source: Source::InnerTube,
		profile: Some(door.name().to_owned()),
		elapsed_ms: 0,
		fallback_reason: None,
	})
}

/// Why the native half of [`fetch`] did not produce a file.
enum NativeFailure {
	/// Over the size limit. Not a failure to work around: yt-dlp would find
	/// the same file.
	TooLarge { bytes: u64, limit: u64 },
	/// A live broadcast. yt-dlp would record it until it was stopped.
	Live,
	/// Every profile failed; the reasons, joined, for the fallback's log line.
	Failed(String),
}

/// What a finished stream came from.
#[derive(Debug, Clone)]
pub struct Streamed {
	pub title: Option<String>,
	pub bytes: u64,
	pub itag: Option<u32>,
	/// The profile that served the last byte.
	pub profile: String,
}

/// Download a track straight into `writer`, with no cache on either end.
///
/// Walks the same profile ladder as [`fetch`]. A profile refused before any
/// audio was handed over costs nothing, and the next one is tried. One refused
/// part-way through can only be replaced by a profile serving the very same
/// format — same itag, same size, so the same bytes — picking up at the byte
/// the last one stopped at; anything else would splice two different files
/// together under the listener. yt-dlp can start a fresh stream only before the
/// first byte has been handed to the reader.
///
/// `extractors` are the ways out to YouTube, from [`Extractor::for_routes`],
/// each tried in turn under the same rules.
///
/// A failure is one joined string, as in the native half of [`fetch`]: the
/// caller only needs to say why the track ended.
pub async fn stream(
	video_id: &str,
	extractors: &[Extractor],
	options: DownloadOptions,
	writer: &mut amhra_audio::StreamWriter,
) -> Result<Streamed, StreamError> {
	let mut reasons: Vec<String> = Vec::new();
	// The format the listener has been hearing, once any of it has arrived.
	let mut committed: Option<(u32, u64)> = None;

	let mut reachable = Vec::new();
	for extractor in extractors {
		let route = extractor.route();
		if !route.reachable().await {
			reasons.push(route.explain("cannot be reached"));
			continue;
		}
		reachable.push(route);
		match stream_via(video_id, extractor, options, writer, &mut committed).await {
			Err(StreamError::Failed(reason)) => reasons.push(route.explain(&reason)),
			settled => return settled,
		}
	}
	let url = format!("https://www.youtube.com/watch?v={video_id}");
	let program = ytdlp::ytdlp_command();
	for route in reachable {
		if writer.sent() > 0 {
			break;
		}
		match ytdlp::stream(route, &program, &url, writer).await {
			Ok(done) => return Ok(done),
			Err(ytdlp::NoStream::Abandoned) => return Err(StreamError::Abandoned),
			Err(ytdlp::NoStream::Failed(reason)) => reasons.push(route.explain(&reason)),
			Err(ytdlp::NoStream::Hopeless(reason)) => {
				reasons.push(reason);
				break;
			}
		}
	}
	Err(StreamError::Failed(reasons.join("; ")))
}

/// [`stream`] over one route. `committed` carries over from the one before.
async fn stream_via(
	video_id: &str,
	extractor: &Extractor,
	options: DownloadOptions,
	writer: &mut amhra_audio::StreamWriter,
	committed: &mut Option<(u32, u64)>,
) -> Result<Streamed, StreamError> {
	let mut reasons: Vec<String> = Vec::new();
	let mut next = 0usize;

	// Not the profiles again right after they were all refused as a bot: each
	// refusal is one more reason for YouTube to refuse the page as well.
	let page_first = writer.sent() == 0 && extractor.refused_lately();
	if page_first {
		match web_stream(extractor, video_id, writer, committed).await {
			Err(StreamError::Failed(reason)) => reasons.push(reason),
			settled => return settled,
		}
	}

	while next < extractor.profile_count() {
		let attempt = match extractor.extract_from(video_id, next, &mut reasons).await {
			Ok(found) => found,
			// The page has nothing for it either: over to yt-dlp.
			Err(error @ innertube::ExtractError::Live) => {
				return Err(StreamError::Failed(error.to_string()));
			}
			Err(error) => {
				let text = error.to_string();
				if !reasons.last().is_some_and(|last| text.ends_with(last.as_str())) {
					reasons.push(text);
				}
				break;
			}
		};
		next = attempt.next;
		let extraction = attempt.extraction;
		let format = &extraction.format;

		// A size of zero is undeclared, not different: it is probed later.
		if let Some((itag, total)) = *committed
			&& (format.itag != itag || ![0, total].contains(&format.content_length))
		{
			reasons.push(format!(
				"{}: serves itag {} rather than the {itag} already playing",
				extraction.profile, format.itag
			));
			continue;
		}

		let offset = writer.sent();
		let client = extractor.client_for(&format.url);
		match download::stream(
			&client,
			format,
			&extraction.user_agent,
			offset,
			options,
			writer,
		)
		.await
		{
			Ok(total) => {
				return Ok(Streamed {
					title: extraction.title,
					bytes: total,
					itag: Some(format.itag),
					profile: extraction.profile,
				});
			}
			Err(download::DownloadError::Abandoned) => return Err(StreamError::Abandoned),
			Err(error) => {
				reasons.push(format!("{}: {error}", extraction.profile));
				if writer.sent() > 0 && committed.is_none() {
					// What the listener has heard fixes the format from here on.
					let total = download::content_length(
						&client,
						format,
						&extraction.user_agent,
					)
					.await
					.unwrap_or(format.content_length);
					*committed = Some((format.itag, total));
				}
			}
		}
	}

	extractor.note_refusal(&reasons);

	// It starts at the beginning, so not once the listener has heard any of it.
	if writer.sent() == 0 && !page_first {
		match web_stream(extractor, video_id, writer, committed).await {
			Err(StreamError::Failed(reason)) => reasons.push(reason),
			settled => return settled,
		}
	}

	Err(StreamError::Failed(if reasons.is_empty() {
		"no client profile was usable".to_owned()
	} else {
		reasons.join("; ")
	}))
}

/// [`web_fetch`] for [`stream`].
async fn web_stream(
	extractor: &Extractor,
	video_id: &str,
	writer: &mut amhra_audio::StreamWriter,
	committed: &mut Option<(u32, u64)>,
) -> Result<Streamed, StreamError> {
	let mut reasons = Vec::new();
	for &door in doors() {
		match web_stream_at(door, extractor, video_id, writer, committed).await {
			Err(StreamError::Failed(reason)) => {
				reasons.push(format!("{}: {reason}", door.name()));
			}
			settled => return settled,
		}
		// It starts at the beginning, so not once the listener has heard any.
		if writer.sent() > 0 {
			break;
		}
	}
	Err(StreamError::Failed(reasons.join("; ")))
}

async fn web_stream_at(
	door: web::Door,
	extractor: &Extractor,
	video_id: &str,
	writer: &mut amhra_audio::StreamWriter,
	committed: &mut Option<(u32, u64)>,
) -> Result<Streamed, StreamError> {
	let song = extractor
		.open_page(door, video_id, 0)
		.await
		.map_err(|error| StreamError::Failed(error.to_string()))?;
	writer.expect(song.bytes);
	let mut stream = web::Download::new(extractor, video_id, song.clone());
	while let Some(audio) =
		stream.next().await.map_err(|error| StreamError::Failed(error.to_string()))?
	{
		if !writer.push(&audio) {
			return Err(StreamError::Abandoned);
		}
		// Should it stop here, only this same file may carry on.
		*committed = Some((song.itag, song.bytes));
	}
	Ok(Streamed {
		title: song.title,
		bytes: song.bytes,
		itag: Some(song.itag),
		profile: door.name().to_owned(),
	})
}

#[derive(Debug, thiserror::Error)]
pub enum StreamError {
	/// The reader went away, so the download stopped. Not a failure: it is
	/// what a skip or a replaced standby looks like from here.
	#[error("nobody is listening any more")]
	Abandoned,
	#[error("{0}")]
	Failed(String),
}

/// Whether a cached track is already on disk, and what is known about it.
///
/// An entry downloaded before indexing existed is backfilled in place. One that
/// cannot be indexed at all — AAC, from before the fallback converted it — is
/// still a hit, reported with no index. The bot deletes those as it starts.
///
/// Reporting it as a miss instead would re-download it on every single play:
/// the fetch would succeed, produce the same un-indexable file, and be a miss
/// again next time. What to do about it is the caller's decision to make, not a
/// reason to hit YouTube in a loop.
async fn cache_hit(
	video_id: &str,
	paths: &CachePaths,
) -> Result<Option<FetchResult>, FetchError> {
	let Ok(metadata) = tokio::fs::metadata(&paths.music).await else {
		return Ok(None);
	};
	if metadata.len() == 0 {
		return Ok(None);
	}

	let mut indexed = tokio::fs::metadata(&paths.index).await.is_ok();
	if !indexed {
		indexed = ytdlp::backfill_index(&paths.music, &paths.index).await?;
	}

	let header =
		if indexed { amhra_audio::index::read_header(&paths.index).ok() } else { None };
	Ok(Some(FetchResult {
		video_id: video_id.to_owned(),
		title: None,
		path: paths.music.clone(),
		index_path: indexed.then(|| paths.index.clone()),
		bytes: metadata.len(),
		frames: 0,
		duration_ms: header.map_or(0, |header| header.duration_ms),
		itag: None,
		source: Source::Cache,
		profile: None,
		elapsed_ms: 0,
		fallback_reason: None,
	}))
}

/// Take the exclusive right to download `video_id`, waiting out any other
/// process that has it. Returns the held lock and whether it had to wait.
///
/// Two fetches of one track used to run side by side — a forced re-fetch
/// joining one already in flight, or two bot processes sharing a cache — and
/// both wrote `<id>.temp.music`. The first to finish renamed it away and the
/// second failed with a bare "No such file or directory" on its own rename.
///
/// The temp name itself cannot change: the players stream from it while it
/// grows. So the lock is a separate file, under `.locks/` so the cache sweep
/// never mistakes it for a track. It is an OS advisory lock, released when the
/// process exits however it exits, so a killed fetch never wedges the next.
/// The file is never deleted: unlinking a lock file another process is
/// waiting on would let a third lock a fresh inode alongside it.
async fn claim(cache_dir: &Path, video_id: &str) -> std::io::Result<(std::fs::File, bool)> {
	let path = cache_dir.join(".locks").join(format!("{video_id}.lock"));
	tokio::task::spawn_blocking(move || {
		if let Some(parent) = path.parent() {
			std::fs::create_dir_all(parent)?;
		}
		let file = std::fs::OpenOptions::new()
			.create(true)
			.truncate(false)
			.write(true)
			.open(&path)?;
		match file.try_lock() {
			Ok(()) => Ok((file, false)),
			Err(std::fs::TryLockError::WouldBlock) => {
				file.lock()?;
				Ok((file, true))
			}
			Err(std::fs::TryLockError::Error(error)) => Err(error),
		}
	})
	.await
	.map_err(std::io::Error::other)?
}

/// Default cache directory, matching the TypeScript side's `cache/`.
pub fn default_cache_dir() -> PathBuf {
	Path::new("cache").to_path_buf()
}
