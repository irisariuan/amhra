//! What the speech recogniser costs to load, hold and let go: time and memory.
//!
//! ```text
//! cargo run --release -p amhra-sidecar --features voice-commands --example recogniser_memory -- \
//!     [--recogniser qwen3-0.6B] [--voice-models models/voice] [--keywords training/wake/keywords.txt]
//! ```
//!
//! Prints one line per step: how long it took and the process's resident
//! memory after it (Linux only, from /proc/self/status; elsewhere "?").
//!
//! 1. the wake word models and the VAD, what the sidecar loads at startup now;
//! 2. the recogniser, what it also loaded at startup before;
//! 3. one three-second command recognised;
//! 4. the recogniser let go, as after `--recogniser-idle-minutes` unused;
//! 5. the recogniser loaded again, as on the next wake word.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use amhra_sidecar::voice_commands::lazy::LazyTranscriber;
use amhra_sidecar::voice_commands::sherpa::{self, Recogniser, SherpaConfig};
use amhra_sidecar::voice_commands::{SAMPLE_RATE, Transcriber};

fn rss() -> String {
	std::fs::read_to_string("/proc/self/status")
		.ok()
		.and_then(|status| {
			let line = status.lines().find(|line| line.starts_with("VmRSS:"))?;
			let kb: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
			Some(format!("{} MB", kb / 1024))
		})
		.unwrap_or_else(|| "?".to_owned())
}

fn step(what: &str, started: Instant) {
	println!("{what:<40} {:>8.0?}   resident {}", started.elapsed(), rss());
}

fn main() {
	let mut models = PathBuf::from("models/voice");
	let mut keywords = PathBuf::from("training/wake/keywords.txt");
	let mut recogniser = Recogniser::Qwen3;
	let mut argv = std::env::args().skip(1);
	while let Some(arg) = argv.next() {
		let mut value = || argv.next().expect("option needs a value");
		match arg.as_str() {
			"--voice-models" => models = value().into(),
			"--keywords" => keywords = value().into(),
			"--recogniser" => recogniser = Recogniser::parse(&value()).expect("unknown recogniser"),
			other => panic!("unknown option {other}"),
		}
	}
	let keywords = std::fs::read_to_string(&keywords).expect("cannot read the keywords");
	let mut config = SherpaConfig::new(models, keywords);
	config.recogniser = recogniser;
	println!("{:<40} {:>8}   resident {}", "nothing loaded", "", rss());

	let started = Instant::now();
	let (_models, load) = sherpa::load_lazily(&config).unwrap_or_else(|error| panic!("{error}"));
	step("1. wake word models and VAD", started);

	let mut lazy = LazyTranscriber::new(recogniser.name(), load, Some(Duration::ZERO));
	let started = Instant::now();
	lazy.warm().unwrap_or_else(|error| panic!("{error}"));
	step(&format!("2. + {} loaded", recogniser.name()), started);

	// A tone, so the recogniser has something to chew on.
	let samples: Vec<f32> = (0..SAMPLE_RATE as usize * 3)
		.map(|i| 0.1 * (i as f32 * 440.0 * std::f32::consts::TAU / SAMPLE_RATE as f32).sin())
		.collect();
	let started = Instant::now();
	let _ = lazy.transcribe(&samples);
	step("3. one 3s command recognised", started);

	let started = Instant::now();
	lazy.unload_idle(Instant::now() + Duration::from_secs(1));
	assert!(!lazy.is_loaded());
	step("4. recogniser let go", started);

	let started = Instant::now();
	lazy.warm().unwrap_or_else(|error| panic!("{error}"));
	step("5. recogniser loaded again", started);
}
