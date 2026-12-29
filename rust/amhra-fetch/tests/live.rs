//! Tests that talk to YouTube.
//!
//! Ignored by default: they depend on a third party that rate-limits, bot-checks
//! and changes its client requirements without notice, so a red run here means
//! "go look", not "the build is broken". Run them deliberately:
//!
//! ```text
//! cargo test -p amhra-fetch --test live -- --ignored --nocapture
//! ```

use std::path::PathBuf;

use amhra_fetch::innertube::{Extractor, load_profiles};

/// Creative Commons, long-lived, and not age- or region-gated.
const VIDEO: &str = "dQw4w9WgXcQ";

fn scratch_dir(name: &str) -> PathBuf {
	let mut path = std::env::temp_dir();
	path.push(format!("amhra-live-{name}-{}", std::process::id()));
	path
}

#[tokio::test]
#[ignore = "talks to YouTube"]
async fn a_profile_still_yields_a_direct_opus_url() {
	let profiles = load_profiles(None).expect("profiles parse");
	let extractor = Extractor::new(profiles).expect("client builds");
	let extraction = extractor.extract(VIDEO).await.expect("some profile works");

	println!("served by profile: {}", extraction.profile);
	assert!(extraction.format.mime_type.contains("opus"));
	assert!(extraction.format.url.starts_with("https://"));
	assert!(extraction.format.content_length > 0, "no contentLength to range over");
	// A JS-capable profile can legitimately return a resolved n parameter.
	if !load_profiles(None).unwrap().iter()
		.any(|p| p.name == extraction.profile && p.needs_player_js)
	{
		assert!(!extraction.format.url.contains("&n="));
	}
}

#[tokio::test]
#[ignore = "talks to YouTube"]
async fn a_track_over_the_size_limit_is_refused_before_downloading() {
	let cache = scratch_dir("too-large");
	tokio::fs::create_dir_all(&cache).await.expect("scratch dir");

	let options = amhra_fetch::FetchOptions {
		cache_dir: cache.clone(),
		profiles: None,
		download: Default::default(),
		allow_fallback: false,
		force: true,
		max_bytes: Some(1024),
		background: None,
	};
	let error = amhra_fetch::fetch(VIDEO, &options, |_, _| {}).await.expect_err("over the limit");
	assert!(
		matches!(error, amhra_fetch::FetchError::TooLarge { bytes, limit: 1024 } if bytes > 1024),
		"{error}"
	);
	let paths = amhra_fetch::download::CachePaths::new(&cache, VIDEO);
	assert!(!paths.music.exists() && !paths.temp_music.exists(), "nothing written");

	tokio::fs::remove_dir_all(&cache).await.ok();
}

#[tokio::test]
#[ignore = "talks to YouTube"]
async fn a_full_fetch_produces_a_playable_indexed_file() {
	let cache = scratch_dir("fetch");
	tokio::fs::create_dir_all(&cache).await.expect("scratch dir");

	let options = amhra_fetch::FetchOptions {
		cache_dir: cache.clone(),
		profiles: None,
		download: Default::default(),
		allow_fallback: false,
		force: true,
		max_bytes: None,
		background: None,
	};
	let result = amhra_fetch::fetch(VIDEO, &options, |_, _| {}).await.expect("fetch succeeds");

	println!("{} bytes in {}ms via {}", result.bytes, result.elapsed_ms, result.source.as_str());
	assert!(result.bytes > 100_000);
	assert!(result.frames > 1_000);
	assert!(result.duration_ms > 200_000);

	// The index must describe the file that was actually written.
	let index = amhra_audio::Index::open(&result.index_path.expect("indexed")).unwrap();
	let header = index.header();
	assert!(header.complete);
	assert_eq!(header.channels, 2);
	assert_eq!(header.sample_rate, 48_000);
	assert!(index.len() > 100, "expected roughly one entry per second");

	// Every indexed offset has to land on a real Opus packet.
	let music = std::fs::read(&result.path).unwrap();
	for position in [0, index.len() / 2, index.len() - 1] {
		let entry = index.get(position).unwrap();
		let toc = music[entry.offset as usize];
		assert!(
			amhra_audio::packet_info(&music[entry.offset as usize..]).is_some(),
			"entry {position} points at {toc:#x}, not an Opus packet"
		);
	}

	tokio::fs::remove_dir_all(&cache).await.ok();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "talks to YouTube"]
async fn two_fetches_of_one_track_do_not_trip_over_each_other() {
	let cache = scratch_dir("race");
	tokio::fs::create_dir_all(&cache).await.expect("scratch dir");

	// Forced, so both miss the cache and both go for `<id>.temp.music` — the
	// second used to fail when the first renamed it out from under it.
	let options = amhra_fetch::FetchOptions {
		cache_dir: cache.clone(),
		profiles: None,
		download: Default::default(),
		allow_fallback: false,
		force: true,
		max_bytes: None,
		background: None,
	};
	let (first, second) = tokio::join!(
		amhra_fetch::fetch(VIDEO, &options, |_, _| {}),
		amhra_fetch::fetch(VIDEO, &options, |_, _| {}),
	);
	let (first, second) = (first.expect("first fetch"), second.expect("second fetch"));

	// One downloaded; the other waited and took the result as a cache hit.
	let mut sources = [first.source.as_str(), second.source.as_str()];
	sources.sort();
	assert_eq!(sources, ["cache", "innertube"]);
	assert_eq!(first.bytes, second.bytes);
	assert!(!cache.join(format!("{VIDEO}.temp.music")).exists());

	tokio::fs::remove_dir_all(&cache).await.ok();
}

#[tokio::test]
#[ignore = "talks to YouTube"]
async fn a_stream_plays_from_memory() {
	let profiles = load_profiles(None).expect("profiles parse");
	let extractor = Extractor::new(profiles).expect("client builds");
	let (mut writer, feed) = amhra_audio::stream::channel();
	let mut reader = amhra_audio::CacheReader::streaming(feed);

	let streamed = amhra_fetch::stream(VIDEO, &[extractor], Default::default(), &mut writer)
		.await
		.expect("the stream completes");
	drop(writer);
	println!("{} bytes via {}", streamed.bytes, streamed.profile);

	reader.refresh().expect("the bytes demux");
	assert!(reader.is_complete());
	let mut frames = 0;
	while reader.next_frame().is_some() {
		frames += 1;
	}
	assert!(frames > 1_000, "only {frames} frames came through");
	assert_eq!(reader.seek(0), 0, "a played stream can still seek back");
}

#[tokio::test]
#[ignore = "talks to YouTube and requires yt-dlp"]
async fn no_native_profiles_streams_opus_through_ytdlp() {
	let extractor = Extractor::new(vec![]).unwrap();
	let (mut writer, feed) = amhra_audio::stream::channel();
	let mut reader = amhra_audio::CacheReader::streaming(feed);
	let result = amhra_fetch::stream("jNQXAC9IVRw", &[extractor], Default::default(), &mut writer)
		.await
		.expect("yt-dlp fallback");
	drop(writer);
	assert_eq!(result.profile, "yt-dlp");
	reader.refresh().expect("WebM Opus");
	assert!(reader.is_complete());
	let mut frames = 0;
	while reader.next_frame().is_some() {
		frames += 1;
	}
	assert!(frames > 900, "only {frames} frames came through");
}

/// A channel that is always on air, by whatever id its broadcast has now:
/// `AMHRA_LIVE_ID=... cargo test -p amhra-fetch --test live -- --ignored broadcast`.
#[tokio::test]
#[ignore = "talks to YouTube, needs yt-dlp and ffmpeg, and AMHRA_LIVE_ID"]
async fn a_broadcast_is_streamed_and_never_downloaded() {
	let id = std::env::var("AMHRA_LIVE_ID").expect("AMHRA_LIVE_ID names a video on air");
	let extractor = Extractor::new(load_profiles(None).unwrap()).unwrap();
	let (mut writer, feed) = amhra_audio::stream::channel();
	let mut reader = amhra_audio::CacheReader::streaming(feed);
	let started = std::time::Instant::now();
	let video = id.clone();
	let streaming = tokio::spawn(async move {
		amhra_fetch::stream(&video, &[extractor], Default::default(), &mut writer).await
	});
	let mut frames = 0;
	while frames < 500 {
		tokio::time::sleep(std::time::Duration::from_millis(50)).await;
		assert!(!streaming.is_finished(), "{:?}", streaming.await);
		assert!(started.elapsed().as_secs() < 60, "only {frames} frames in a minute");
		reader.refresh().expect("WebM Opus");
		while reader.next_frame().is_some() {
			if frames == 0 {
				println!("first audio after {:?}", started.elapsed());
			}
			frames += 1;
		}
	}
	println!("{frames} frames after {:?}", started.elapsed());
	// A skip: the download has to end by itself.
	drop(reader);
	let ended = tokio::time::timeout(std::time::Duration::from_secs(15), streaming).await;
	assert!(matches!(ended.unwrap().unwrap(), Err(amhra_fetch::StreamError::Abandoned)));

	let dir = scratch_dir("broadcast");
	let options = amhra_fetch::FetchOptions {
		cache_dir: dir.clone(),
		profiles: None,
		download: Default::default(),
		allow_fallback: true,
		force: false,
		max_bytes: None,
		background: None,
	};
	let error = amhra_fetch::fetch(&id, &options, |_, _| {}).await.expect_err("it never ends");
	println!("{error}");
	tokio::fs::remove_dir_all(&dir).await.ok();
}

/// Exercise the shipped CLI with only the JS profile and no downloader fallback.
#[test]
#[ignore = "talks to YouTube and requires Deno plus local EJS"]
fn native_js_profile_downloads_without_ytdlp() {
	let cache = scratch_dir("native-js");
	std::fs::create_dir_all(&cache).unwrap();
	let profiles = cache.join("profiles.json");
	let mut config: serde_json::Value =
		serde_json::from_str(include_str!("../src/profiles.json")).unwrap();
	config["profiles"].as_array_mut().unwrap().retain(|p| p["needsPlayerJs"] == true);
	std::fs::write(&profiles, config.to_string()).unwrap();

	let output = std::process::Command::new(env!("CARGO_BIN_EXE_amhra-fetch"))
		.args(["jNQXAC9IVRw", "--no-fallback", "--force", "--cache-dir"])
		.arg(&cache)
		.arg("--profiles")
		.arg(profiles)
		.output().unwrap();
	let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
	assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
	assert_eq!(result["source"], "innertube");
	assert!(result["frames"].as_u64().unwrap() > 900);
	let paths = amhra_fetch::download::CachePaths::new(&cache, "jNQXAC9IVRw");
	assert!(paths.index.exists() && paths.music.exists());
	std::fs::remove_dir_all(cache).unwrap();
}

#[tokio::test]
#[ignore = "talks to YouTube"]
async fn the_web_page_alone_gives_a_whole_song() {
	let cache = scratch_dir("web");
	tokio::fs::create_dir_all(&cache).await.expect("scratch dir");
	let none = cache.join("none.json");
	std::fs::write(&none, r#"{"profiles":[]}"#).expect("written");

	let options = amhra_fetch::FetchOptions {
		cache_dir: cache.clone(),
		profiles: Some(none),
		download: Default::default(),
		allow_fallback: false,
		force: true,
		max_bytes: None,
		background: None,
	};
	let result = amhra_fetch::fetch(VIDEO, &options, |_, _| {}).await.expect("fetch succeeds");
	assert_eq!(result.profile.as_deref(), Some("web page"));
	assert!(result.duration_ms > 200_000 && result.frames > 10_000);

	tokio::fs::remove_dir_all(&cache).await.ok();
}
