//! `amhra-fetch` — download a YouTube track into the bot's cache.
//!
//! Drop-in replacement for the `yt-dlp` spawn in `lib/voice/stream.ts`:
//! progress goes to stderr as plain lines, and the last line of stdout is a
//! single JSON object describing the result.
//!
//! ```text
//! amhra-fetch <url|video-id> [--cache-dir DIR] [--profiles FILE]
//!                            [--chunk-size BYTES] [--concurrency N]
//!                            [--max-bytes BYTES] [--background]
//!                            [--no-fallback] [--force] [--quiet]
//!                            [--no-quic] [--embed-only]
//!                            [--captions]
//!
//! With `--captions`, nothing is downloaded: the result is the subtitles the
//! video has, `{"ok":true,"captions":[{"id","language","name","auto","url"}]}`.
//!
//! With `--max-bytes`, a track larger than that is not downloaded: the result
//! is `{"ok":false,"tooLarge":true,"bytes":N,"limit":N,"error":"..."}`.
//!
//! The yt-dlp fallback only learns the size as the bytes arrive, while a
//! player may already be following the partial file, so it applies
//! `--max-bytes` only with `--background` (a queue-ahead prefetch). A line
//! `play` on stdin then says a player has joined, and lifts the limit.
//! ```

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use amhra_fetch::{FetchOptions, FetchResult, download::DownloadOptions};

fn usage() -> ! {
	eprintln!(
		"usage: amhra-fetch <url|video-id> [--cache-dir DIR] [--profiles FILE]\n\
		 \x20                  [--chunk-size BYTES] [--concurrency N] [--max-bytes BYTES]\n\
		 \x20                  [--background] [--no-fallback] [--force] [--quiet] [--no-quic] [--embed-only]\n\
		 \x20                  [--captions]"
	);
	std::process::exit(2)
}

struct Args {
	input: String,
	options: FetchOptions,
	quiet: bool,
	/// Only list the subtitles
	captions: bool,
}

fn parse_args() -> Args {
	let mut input: Option<String> = None;
	let mut download = DownloadOptions::default();
	let mut cache_dir = amhra_fetch::default_cache_dir();
	let mut profiles: Option<PathBuf> = None;
	let mut allow_fallback = true;
	let mut force = false;
	let mut quiet = false;
	let mut captions = false;
	let mut max_bytes: Option<u64> = None;
	let mut background = false;

	let mut args = std::env::args().skip(1);
	while let Some(arg) = args.next() {
		let mut value = |name: &str| args.next().unwrap_or_else(|| {
			eprintln!("{name} needs a value");
			usage()
		});
		match arg.as_str() {
			"--cache-dir" => cache_dir = PathBuf::from(value("--cache-dir")),
			"--profiles" => profiles = Some(PathBuf::from(value("--profiles"))),
			"--chunk-size" => {
				download.chunk_size = value("--chunk-size").parse().unwrap_or_else(|_| usage())
			}
			"--concurrency" => {
				download.concurrency = value("--concurrency").parse().unwrap_or_else(|_| usage())
			}
			"--attempts" => {
				download.attempts = value("--attempts").parse().unwrap_or_else(|_| usage())
			}
			"--max-bytes" => {
				max_bytes = Some(value("--max-bytes").parse().unwrap_or_else(|_| usage()))
			}
			"--background" => background = true,
			"--no-fallback" => allow_fallback = false,
			"--force" => force = true,
			"--no-quic" => amhra_fetch::without_quic(),
			"--captions" => captions = true,
			"--embed-only" => amhra_fetch::embed_only(),
			"--quiet" | "-q" => quiet = true,
			"--help" | "-h" => usage(),
			// A leading dash is valid in an eleven-character YouTube ID.
			// Known flags take precedence, and a second ID cannot replace the first.
			id if input.is_none() && amhra_fetch::innertube::video_id(id).as_deref() == Some(id) => {
				input = Some(id.to_owned());
			}
			other if other.starts_with('-') => {
				eprintln!("unknown option: {other}");
				usage()
			}
			other if input.is_none() => input = Some(other.to_owned()),
			_ => usage(),
		}
	}

	if download.concurrency == 0 || download.chunk_size == 0 {
		eprintln!("--concurrency and --chunk-size must be positive");
		usage()
	}

	let background = background.then(|| {
		let joined = Arc::new(AtomicBool::new(false));
		let flag = Arc::clone(&joined);
		// A blocking reader on its own thread: it never holds up exit, and the
		// pipe buffers a `play` sent before this starts reading.
		std::thread::spawn(move || {
			for line in std::io::stdin().lines() {
				match line {
					Ok(line) if line.trim() == "play" => flag.store(true, Ordering::SeqCst),
					Ok(_) => {}
					Err(_) => break,
				}
			}
		});
		joined
	});

	Args {
		input: input.unwrap_or_else(|| usage()),
		options: FetchOptions {
			cache_dir,
			profiles,
			download,
			allow_fallback,
			force,
			max_bytes,
			background,
		},
		quiet,
		captions,
	}
}

fn as_json(result: &FetchResult) -> String {
	let escape = |text: &str| serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_owned());
	let mut out = String::from("{");
	out.push_str(&format!("\"ok\":true,\"videoId\":{}", escape(&result.video_id)));
	out.push_str(&format!(",\"path\":{}", escape(&result.path.to_string_lossy())));
	match &result.index_path {
		Some(path) => out.push_str(&format!(",\"index\":{}", escape(&path.to_string_lossy()))),
		None => out.push_str(",\"index\":null"),
	}
	match &result.title {
		Some(title) => out.push_str(&format!(",\"title\":{}", escape(title))),
		None => out.push_str(",\"title\":null"),
	}
	out.push_str(&format!(",\"bytes\":{}", result.bytes));
	out.push_str(&format!(",\"frames\":{}", result.frames));
	out.push_str(&format!(",\"durationMs\":{}", result.duration_ms));
	match result.itag {
		Some(itag) => out.push_str(&format!(",\"itag\":{itag}")),
		None => out.push_str(",\"itag\":null"),
	}
	out.push_str(&format!(",\"source\":{}", escape(result.source.as_str())));
	match &result.profile {
		Some(profile) => out.push_str(&format!(",\"profile\":{}", escape(profile))),
		None => out.push_str(",\"profile\":null"),
	}
	out.push_str(&format!(",\"elapsedMs\":{}", result.elapsed_ms));
	match &result.fallback_reason {
		Some(reason) => out.push_str(&format!(",\"fallbackReason\":{}", escape(reason))),
		None => out.push_str(",\"fallbackReason\":null"),
	}
	out.push('}');
	out
}

#[tokio::main]
async fn main() -> ExitCode {
	let args = parse_args();

	// Progress is reported at most once per 5% so a long track does not flood
	// the log the bot writes every line of to disk.
	let mut last_reported = 0u64;
	let quiet = args.quiet;
	if quiet {
		amhra_fetch::quiet();
	}
	if args.captions {
		let (answer, code) = match amhra_fetch::captions(&args.input, &args.options).await {
			Ok(tracks) => (serde_json::json!({"ok": true, "captions": tracks}), ExitCode::SUCCESS),
			Err(error) => (serde_json::json!({"ok": false, "error": error}), ExitCode::FAILURE),
		};
		println!("{answer}");
		return code;
	}
	let on_progress = move |done: u64, total: u64| {
		if quiet || total == 0 {
			return;
		}
		let percent = done * 100 / total;
		if percent >= last_reported + 5 || done == total {
			last_reported = percent;
			eprintln!("progress {percent}% ({done}/{total})");
		}
	};

	match amhra_fetch::fetch(&args.input, &args.options, on_progress).await {
		Ok(result) => {
			if !args.quiet {
				eprintln!(
					"{} via {} in {}ms ({} bytes, {} frames)",
					result.video_id,
					result.source.as_str(),
					result.elapsed_ms,
					result.bytes,
					result.frames
				);
			}
			println!("{}", as_json(&result));
			ExitCode::SUCCESS
		}
		Err(amhra_fetch::FetchError::TooLarge { bytes, limit }) => {
			if !args.quiet {
				eprintln!("too large to cache: {bytes} bytes, limit {limit}");
			}
			println!(
				"{{\"ok\":false,\"tooLarge\":true,\"bytes\":{bytes},\"limit\":{limit},\"error\":\"too large to cache\"}}"
			);
			ExitCode::FAILURE
		}
		Err(error) => {
			let message = serde_json::to_string(&error.to_string())
				.unwrap_or_else(|_| "\"unknown error\"".to_owned());
			println!("{{\"ok\":false,\"error\":{message}}}");
			eprintln!("fetch failed: {error}");
			ExitCode::FAILURE
		}
	}
}
