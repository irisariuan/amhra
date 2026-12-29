//! Ranged, concurrent download straight into the cache.
//!
//! YouTube throttles an unranged GET to roughly playback speed — measured at
//! 32KB/s against 7MB/s for the same file requested as ranges. So the download
//! is always chunked, never a single stream, and the chunks are fetched several
//! at a time.
//!
//! Chunks are *consumed* in order even though they are *fetched* out of order:
//! `buffered` hands them back in sequence, which keeps the file on disk
//! contiguous at every instant and lets the demuxer index the bytes as they
//! land. A player following the live cache file therefore never sees a hole,
//! and memory in flight is capped at `concurrency * chunk_size`.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use amhra_audio::{CacheIndexer, StreamWriter};
use futures_util::{Stream, StreamExt};
use tokio::io::AsyncWriteExt;

use crate::format::AudioFormat;

#[derive(Debug, thiserror::Error)]
pub enum DownloadError {
	#[error("http: {0}")]
	Http(#[from] reqwest::Error),
	#[error("i/o: {0}")]
	Io(#[from] std::io::Error),
	#[error("indexing: {0}")]
	Index(#[from] amhra_audio::Error),
	#[error("server ignored the range request for chunk at {offset} (status {status})")]
	NoRangeSupport { offset: u64, status: u16 },
	/// The media host rejected the URL outright. Distinct from a range problem:
	/// the URL itself is expired, IP-bound, or failed a bot check, so the fix is
	/// a different client profile, not a different request shape.
	#[error("media host refused the URL at offset {offset} (status {status})")]
	Forbidden { offset: u64, status: u16 },
	/// The media host has trouble of its own, and still had after some tries.
	#[error("media host failed at offset {offset} (status {status})")]
	HostTrouble { offset: u64, status: u16 },
	#[error("chunk at {offset} failed after {attempts} attempts: {source}")]
	ChunkFailed { offset: u64, attempts: u32, source: reqwest::Error },
	#[error("download produced no bytes")]
	Empty,
	/// A stream's listener went away, so the rest is not worth fetching.
	#[error("nobody is listening any more")]
	Abandoned,
	/// Bigger than the caller's size limit; checked before anything is fetched.
	#[error("{bytes} bytes is over the {limit} byte limit")]
	TooLarge { bytes: u64, limit: u64 },
}

#[derive(Debug, Clone, Copy)]
pub struct DownloadOptions {
	pub chunk_size: u64,
	pub concurrency: usize,
	pub attempts: u32,
}

impl Default for DownloadOptions {
	fn default() -> Self {
		// 1MiB chunks land in ~150ms each on a warm connection, which is small
		// enough that the first one reaches the player almost immediately and
		// large enough that per-request overhead stays irrelevant.
		Self { chunk_size: 1 << 20, concurrency: 4, attempts: 3 }
	}
}

/// Where a cached track and its sidecar live, in both their states.
#[derive(Debug, Clone)]
pub struct CachePaths {
	pub music: PathBuf,
	pub index: PathBuf,
	pub temp_music: PathBuf,
	pub temp_index: PathBuf,
}

impl CachePaths {
	/// Mirrors the layout the TypeScript side already uses: `<id>.music` when
	/// complete, `<id>.temp.music` while in flight.
	pub fn new(cache_dir: &Path, video_id: &str) -> Self {
		Self {
			music: cache_dir.join(format!("{video_id}.music")),
			index: cache_dir.join(format!("{video_id}.idx")),
			temp_music: cache_dir.join(format!("{video_id}.temp.music")),
			temp_index: cache_dir.join(format!("{video_id}.temp.idx")),
		}
	}

	pub(crate) async fn discard_temps(&self) {
		let _ = tokio::fs::remove_file(&self.temp_music).await;
		let _ = tokio::fs::remove_file(&self.temp_index).await;
	}
}

#[derive(Debug, Clone, Copy)]
pub struct DownloadSummary {
	pub bytes: u64,
	pub frames: u64,
	pub duration_ms: u32,
	pub elapsed: Duration,
}

/// Fetch `format` into the cache, indexing as it goes.
///
/// A failure leaves nothing behind: the temporary files are removed rather than
/// promoted, so a killed or errored download can never be mistaken for a cache
/// hit on the next play.
///
/// With `max_bytes`, a file over it ends in [`DownloadError::TooLarge`] before
/// a byte of it is fetched.
pub async fn download(
	client: &reqwest::Client,
	format: &AudioFormat,
	user_agent: &str,
	paths: &CachePaths,
	options: DownloadOptions,
	max_bytes: Option<u64>,
	mut on_progress: impl FnMut(u64, u64),
) -> Result<DownloadSummary, DownloadError> {
	let started = Instant::now();
	match run(client, format, user_agent, paths, options, max_bytes, &mut on_progress).await {
		Ok(mut summary) => {
			summary.elapsed = started.elapsed();
			Ok(summary)
		}
		Err(error) => {
			paths.discard_temps().await;
			Err(error)
		}
	}
}

async fn run(
	client: &reqwest::Client,
	format: &AudioFormat,
	user_agent: &str,
	paths: &CachePaths,
	options: DownloadOptions,
	max_bytes: Option<u64>,
	on_progress: &mut impl FnMut(u64, u64),
) -> Result<DownloadSummary, DownloadError> {
	// Checked against the same size the chunks are cut from, so the limit holds
	// whether that size was declared or had to be probed.
	let total = content_length(client, format, user_agent).await?;
	if let Some(limit) = max_bytes
		&& total > limit
	{
		return Err(DownloadError::TooLarge { bytes: total, limit });
	}

	let mut cache = CacheWriter::create(paths).await?;
	let mut chunks = chunks(client, &format.url, user_agent, 0, total, options);
	while let Some(chunk) = chunks.next().await {
		cache.write(&chunk?).await?;
		on_progress(cache.written, total);
	}
	cache.publish(paths, format.duration_ms).await
}

/// A cache entry being written: the audio, and its index alongside.
pub(crate) struct CacheWriter {
	file: tokio::fs::File,
	indexer: CacheIndexer,
	pub(crate) written: u64,
}

impl CacheWriter {
	pub(crate) async fn create(paths: &CachePaths) -> Result<Self, DownloadError> {
		if let Some(parent) = paths.temp_music.parent() {
			tokio::fs::create_dir_all(parent).await?;
		}
		Ok(Self {
			file: tokio::fs::File::create(&paths.temp_music).await?,
			indexer: CacheIndexer::create(&paths.temp_index)?,
			written: 0,
		})
	}

	pub(crate) async fn write(&mut self, bytes: &[u8]) -> Result<(), DownloadError> {
		self.file.write_all(bytes).await?;
		// Indexing runs on the same thread as the write. It costs a few
		// microseconds per megabyte, far below the network wait it hides behind.
		self.indexer.feed(bytes)?;
		self.written += bytes.len() as u64;
		Ok(())
	}

	/// `duration_ms` is for a file that does not say its own.
	pub(crate) async fn publish(
		mut self,
		paths: &CachePaths,
		duration_ms: u32,
	) -> Result<DownloadSummary, DownloadError> {
		if self.written == 0 {
			return Err(DownloadError::Empty);
		}
		self.file.flush().await?;
		self.file.sync_data().await?;
		drop(self.file);
		let summary = self.indexer.finish()?;

		// Publish both files only once both are whole, and the audio before the
		// index: a reader that finds an index must find the audio it describes.
		tokio::fs::rename(&paths.temp_music, &paths.music).await?;
		tokio::fs::rename(&paths.temp_index, &paths.index).await?;

		Ok(DownloadSummary {
			bytes: self.written,
			frames: summary.frames,
			duration_ms: if summary.duration_ms > 0 { summary.duration_ms } else { duration_ms },
			elapsed: Duration::ZERO,
		})
	}
}

/// Fetch `format` from byte `offset` to the end, handing each chunk to
/// `writer` instead of the cache. Returns the track's total size.
///
/// Nothing touches the disk and nothing is indexed: the reader on the other
/// end demuxes the bytes itself, and keeps them only as long as it is loaded.
/// Starting past zero is how a stream refused part-way through carries on
/// under another client's URL for the same format without replaying a byte.
pub async fn stream(
	client: &reqwest::Client,
	format: &AudioFormat,
	user_agent: &str,
	offset: u64,
	options: DownloadOptions,
	writer: &mut StreamWriter,
) -> Result<u64, DownloadError> {
	let total = content_length(client, format, user_agent).await?;
	if offset == 0 {
		writer.expect(total);
	}
	let mut chunks = chunks(client, &format.url, user_agent, offset, total, options);
	while let Some(chunk) = chunks.next().await {
		if !writer.push(&chunk?) {
			return Err(DownloadError::Abandoned);
		}
	}
	Ok(total)
}

/// The size of the file behind `format`.
///
/// `contentLength` is normally present; when it is not, one probing range
/// reveals the total from the Content-Range header.
pub async fn content_length(
	client: &reqwest::Client,
	format: &AudioFormat,
	user_agent: &str,
) -> Result<u64, DownloadError> {
	match format.content_length {
		0 => probe_length(client, &format.url, user_agent).await,
		known => Ok(known),
	}
}

/// The byte ranges covering `start..total`, in order.
fn ranges(start: u64, total: u64, chunk_size: u64) -> Vec<(u64, u64)> {
	(start..total)
		.step_by(chunk_size as usize)
		.map(|from| (from, (from + chunk_size).min(total) - 1))
		.collect()
}

/// Every chunk from `start` to the end, fetched several at a time and yielded
/// in file order.
fn chunks<'a>(
	client: &'a reqwest::Client,
	url: &'a str,
	user_agent: &'a str,
	start: u64,
	total: u64,
	options: DownloadOptions,
) -> impl Stream<Item = Result<bytes::Bytes, DownloadError>> + 'a {
	futures_util::stream::iter(ranges(start, total, options.chunk_size))
		.map(move |(from, to)| fetch_range(client, url, user_agent, from, to, options.attempts))
		.buffered(options.concurrency)
}

/// Name a non-206 response for what it actually is.
fn classify(offset: u64, status: reqwest::StatusCode) -> DownloadError {
	if status.is_client_error() {
		DownloadError::Forbidden { offset, status: status.as_u16() }
	} else {
		DownloadError::NoRangeSupport { offset, status: status.as_u16() }
	}
}

// The watch page and media server use different origins. Send only the
// YouTube origin as referrer, never the video URL or a YouTube cookie.
fn media_request(client: &reqwest::Client, url: &str, user_agent: &str) -> reqwest::RequestBuilder {
	let request = client.get(url).header("User-Agent", user_agent);
	if reqwest::Url::parse(url).is_ok_and(|u| {
		u.scheme() == "https" && u.host_str().is_some_and(|h| h.ends_with(".googlevideo.com"))
	}) {
		request.header("Origin", "https://www.youtube.com")
			.header("Referer", "https://www.youtube.com/")
			.header("Accept-Language", "en")
	} else {
		request
	}
}

/// Ask for the first byte and read the total out of `Content-Range`.
async fn probe_length(
	client: &reqwest::Client,
	url: &str,
	user_agent: &str,
) -> Result<u64, DownloadError> {
	let response =
		media_request(client, url, user_agent).header("Range", "bytes=0-0").send().await?;
	// A refused probe is the same refused URL the chunk path reports, and it
	// should read that way in the log rather than as a bare HTTP status.
	if response.status().is_client_error() {
		return Err(classify(0, response.status()));
	}
	let total = response
		.headers()
		.get(reqwest::header::CONTENT_RANGE)
		.and_then(|value| value.to_str().ok())
		.and_then(|value| value.rsplit('/').next()?.parse::<u64>().ok());
	match total {
		Some(total) if total > 0 => Ok(total),
		// Without a length there is nothing to divide into ranges, and an
		// unranged GET is the throttled path this module exists to avoid.
		_ => Err(DownloadError::NoRangeSupport {
			offset: 0,
			status: response.status().as_u16(),
		}),
	}
}

/// One chunk, retried on transient failure.
///
/// Retries matter more here than elsewhere: a download is dozens of requests
/// and any one of them failing would otherwise discard the whole track.
async fn fetch_range(
	client: &reqwest::Client,
	url: &str,
	user_agent: &str,
	start: u64,
	end: u64,
	attempts: u32,
) -> Result<bytes::Bytes, DownloadError> {
	let mut last: Option<reqwest::Error> = None;

	for attempt in 0..attempts {
		if attempt > 0 {
			// 100ms, 200ms, 400ms — enough to ride out a reset, short enough
			// that the listener does not notice.
			tokio::time::sleep(Duration::from_millis(100 << (attempt - 1))).await;
		}

		let response = match media_request(client, url, user_agent)
			.header("Range", format!("bytes={start}-{end}"))
			.send()
			.await
		{
				Ok(response) => response,
				Err(error) => {
					last = Some(error);
					continue;
				}
			};

		let status = response.status();
		if status != reqwest::StatusCode::PARTIAL_CONTENT {
			// A 200 here means the server ignored the range and is about to
			// stream the whole file at throttled speed. Refuse rather than
			// silently write the wrong bytes at the wrong offset. Anything in
			// the 4xx range is a rejected URL instead, which no retry or range
			// tweak recovers from — only the next profile can.
			return Err(classify(start, status));
		}

		match response.bytes().await {
			Ok(bytes) => return Ok(bytes),
			Err(error) => last = Some(error),
		}
	}

	Err(DownloadError::ChunkFailed {
		offset: start,
		attempts,
		source: last.expect("at least one attempt ran"),
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn cache_paths_match_the_typescript_layout() {
		let paths = CachePaths::new(Path::new("/srv/amhra/cache"), "dQw4w9WgXcQ");
		assert!(paths.music.ends_with("dQw4w9WgXcQ.music"));
		assert!(paths.index.ends_with("dQw4w9WgXcQ.idx"));
		assert!(paths.temp_music.ends_with("dQw4w9WgXcQ.temp.music"));
		assert!(paths.temp_index.ends_with("dQw4w9WgXcQ.temp.idx"));
	}

	#[tokio::test]
	async fn a_format_over_the_limit_is_refused_before_any_request() {
		let dir = std::env::temp_dir().join(format!("amhra-fetch-limit-{}", std::process::id()));
		let paths = CachePaths::new(&dir, "oversized00");
		// The URL goes nowhere: reaching the network at all would fail the test
		// with an http error instead of TooLarge.
		let format = AudioFormat {
			itag: 251,
			url: "http://127.0.0.1:9/never".to_owned(),
			mime_type: "audio/webm; codecs=\"opus\"".to_owned(),
			bitrate: 128_000,
			content_length: 2048,
			duration_ms: 1000,
		};
		let _ = rustls::crypto::ring::default_provider().install_default();
		let result = download(
			&reqwest::Client::new(),
			&format,
			"test",
			&paths,
			DownloadOptions::default(),
			Some(1024),
			|_, _| {},
		)
		.await;
		assert!(matches!(result, Err(DownloadError::TooLarge { bytes: 2048, limit: 1024 })));
		assert!(!paths.temp_music.exists() && !paths.music.exists());
	}

	#[test]
	fn only_youtube_media_receives_the_watch_origin() {
		let _ = rustls::crypto::ring::default_provider().install_default();
		let client = reqwest::Client::new();
		let request = |url| super::media_request(&client, url, "test").build().unwrap();
		let media = request("https://cdn.googlevideo.com/videoplayback");
		assert_eq!(media.headers()["referer"], "https://www.youtube.com/");
		assert_eq!(media.headers()["origin"], "https://www.youtube.com");
		assert!(!media.headers().contains_key("cookie"));
		assert!(!media.headers().contains_key("authorization"));
		assert!(!request("https://cdn.googlevideo.com.invalid/").headers().contains_key("origin"));
	}

	#[test]
	fn ranges_cover_the_file_exactly() {
		let total = 2_500_000u64;
		let chunk = 1u64 << 20;
		let ranges = ranges(0, total, chunk);

		assert_eq!(ranges.len(), 3);
		assert_eq!(ranges[0], (0, 1_048_575));
		assert_eq!(ranges[2], (2_097_152, 2_499_999));
		let covered: u64 = ranges.iter().map(|(start, end)| end - start + 1).sum();
		assert_eq!(covered, total);
		// No overlaps: an overlap would corrupt the file with duplicated bytes.
		assert!(ranges.windows(2).all(|pair| pair[0].1 + 1 == pair[1].0));
	}

	#[test]
	fn ranges_can_resume_part_way_without_overlap() {
		let ranges = ranges(1_500_000, 2_500_000, 1 << 20);
		assert_eq!(ranges, [(1_500_000, 2_499_999)]);
		assert!(super::ranges(2_500_000, 2_500_000, 1 << 20).is_empty());
	}

	#[test]
	fn a_rejected_url_is_not_reported_as_a_range_problem() {
		let forbidden = classify(0, reqwest::StatusCode::FORBIDDEN);
		assert!(matches!(forbidden, DownloadError::Forbidden { status: 403, .. }));
		assert!(forbidden.to_string().contains("refused the URL"));

		// A 200 really is the range being ignored, and must keep saying so.
		let ignored = classify(4096, reqwest::StatusCode::OK);
		assert!(matches!(ignored, DownloadError::NoRangeSupport { offset: 4096, status: 200 }));
	}

	#[test]
	fn default_options_bound_memory() {
		let options = DownloadOptions::default();
		assert!(options.chunk_size * options.concurrency as u64 <= 8 << 20);
	}
}
