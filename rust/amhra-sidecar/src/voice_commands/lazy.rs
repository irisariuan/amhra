//! The recogniser, loaded when it is needed and let go when it is not.
//!
//! ```text
//! startup ──▶ (nothing loaded)
//!   wake word ─▶ load ──▶ commands ──▶ … idle for `idle` ─▶ let go ─▶ (nothing loaded)
//!               (while they are still speaking)
//! ```
//!
//! Qwen3-ASR 0.6B takes about a gigabyte of memory, and it used to be loaded
//! before the sidecar answered anything and kept until it exited, whether
//! anyone ever spoke to the bot or not. Now it is loaded the first time a wake
//! word is heard — the engine asks for it then, so it loads while the person
//! is still saying their command — and dropped after `idle` with nothing to
//! recognise.
//!
//! A load that fails is not tried again for [`RETRY_AFTER`], so a broken model
//! file is reported once per wave of commands, not on every one.

use std::time::{Duration, Instant};

use super::{LoadTranscriber, ModelError, Transcriber, Transcript};

/// How long a recogniser that would not load is left before trying again.
pub const RETRY_AFTER: Duration = Duration::from_secs(30);

pub struct LazyTranscriber {
	/// For the log: `qwen3-0.6B`, `sensevoice`, …
	name: String,
	load: LoadTranscriber,
	loaded: Option<Box<dyn Transcriber>>,
	/// When it last recognised anything, or was asked to be ready.
	used: Instant,
	/// How long it may sit unused before it is let go. `None` keeps it.
	idle: Option<Duration>,
	/// The last load that failed: when, and why.
	failed: Option<(Instant, String)>,
	/// Loads so far, for the log and the tests.
	loads: u32,
}

impl LazyTranscriber {
	/// Nothing is loaded until it is first needed. `idle` of `None` keeps the
	/// recogniser loaded once it is.
	pub fn new(name: impl Into<String>, load: LoadTranscriber, idle: Option<Duration>) -> Self {
		Self { name: name.into(), load, loaded: None, used: Instant::now(), idle, failed: None, loads: 0 }
	}

	/// How many times the recogniser has been loaded.
	pub fn loads(&self) -> u32 {
		self.loads
	}

	fn get(&mut self) -> Result<&mut dyn Transcriber, ModelError> {
		self.used = Instant::now();
		if self.loaded.is_none() {
			if let Some((at, reason)) = &self.failed
				&& at.elapsed() < RETRY_AFTER
			{
				return Err(ModelError::Load { what: "the recogniser", reason: reason.clone() });
			}
			let started = Instant::now();
			match (self.load)() {
				Ok(loaded) => {
					self.loads += 1;
					self.failed = None;
					eprintln!("voice commands: {} loaded in {:?}", self.name, started.elapsed());
					self.loaded = Some(loaded);
				}
				Err(error) => {
					eprintln!("voice commands: could not load {}: {error}", self.name);
					self.failed = Some((Instant::now(), error.to_string()));
					return Err(error);
				}
			}
		}
		// Just filled, if it was empty.
		Ok(self.loaded.as_deref_mut().expect("loaded above"))
	}
}

impl Transcriber for LazyTranscriber {
	fn transcribe(&mut self, samples: &[f32]) -> Result<Transcript, ModelError> {
		self.get()?.transcribe(samples)
	}

	fn transcribe_in(&mut self, samples: &[f32], language: Option<&str>) -> Result<Transcript, ModelError> {
		self.get()?.transcribe_in(samples, language)
	}

	fn transcribe_partial(&mut self, samples: &[f32], language: Option<&str>) -> Result<Transcript, ModelError> {
		self.get()?.transcribe_partial(samples, language)
	}

	fn transcribe_hinted(
		&mut self,
		samples: &[f32],
		language: Option<&str>,
		hint: Option<&Transcript>,
	) -> Result<Transcript, ModelError> {
		self.get()?.transcribe_hinted(samples, language, hint)
	}

	fn warm(&mut self) -> Result<(), ModelError> {
		self.get().map(|_| ())
	}

	fn is_loaded(&self) -> bool {
		self.loaded.is_some()
	}

	fn unload_idle(&mut self, now: Instant) -> Option<Instant> {
		let idle = self.idle?;
		self.loaded.as_ref()?;
		let at = self.used + idle;
		if now < at {
			return Some(at);
		}
		self.loaded = None;
		give_back_memory();
		eprintln!("voice commands: let go of {} after {:?} unused", self.name, now.duration_since(self.used));
		None
	}
}

/// Hand freed memory back to the system. glibc keeps what a model freed in
/// its arenas for the next allocation: measured with Qwen3-ASR 0.6B, letting
/// go of it took the sidecar from 1385MB to 729MB resident without this, and
/// to about the 56MB of the wake word models with it. Other allocators, as on
/// macOS, give it back by themselves.
pub fn give_back_memory() {
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	{
		unsafe extern "C" {
			fn malloc_trim(pad: usize) -> std::ffi::c_int;
		}
		// SAFETY: malloc_trim takes no pointers and only releases memory
		// glibc already holds free; it is safe to call from any thread.
		unsafe {
			malloc_trim(0);
		}
	}
}

#[cfg(test)]
mod tests {
	use std::sync::Arc;
	use std::sync::atomic::{AtomicU32, Ordering};

	use super::*;

	struct Echo;

	impl Transcriber for Echo {
		fn transcribe(&mut self, samples: &[f32]) -> Result<Transcript, ModelError> {
			Ok(Transcript { text: samples.len().to_string(), lang: None })
		}
	}

	fn counting(fail: bool) -> (LoadTranscriber, Arc<AtomicU32>) {
		let calls = Arc::new(AtomicU32::default());
		let counted = Arc::clone(&calls);
		let load: LoadTranscriber = Box::new(move || {
			counted.fetch_add(1, Ordering::Relaxed);
			if fail {
				Err(ModelError::Load { what: "the recogniser", reason: "broken".to_owned() })
			} else {
				Ok(Box::new(Echo) as Box<dyn Transcriber>)
			}
		});
		(load, calls)
	}

	#[test]
	fn nothing_is_loaded_until_it_is_needed() {
		let (load, calls) = counting(false);
		let mut lazy = LazyTranscriber::new("echo", load, Some(Duration::from_secs(60)));
		assert!(!lazy.is_loaded());
		assert_eq!(calls.load(Ordering::Relaxed), 0);
		assert_eq!(lazy.transcribe(&[0.0; 3]).unwrap().text, "3");
		assert_eq!(lazy.transcribe(&[0.0; 4]).unwrap().text, "4");
		assert!(lazy.is_loaded());
		assert_eq!(calls.load(Ordering::Relaxed), 1);
	}

	#[test]
	fn warming_loads_it_once() {
		let (load, calls) = counting(false);
		let mut lazy = LazyTranscriber::new("echo", load, None);
		lazy.warm().unwrap();
		lazy.warm().unwrap();
		lazy.transcribe(&[0.0]).unwrap();
		assert_eq!(calls.load(Ordering::Relaxed), 1);
	}

	#[test]
	fn it_is_let_go_when_idle_and_loaded_again_when_needed() {
		let (load, calls) = counting(false);
		let idle = Duration::from_secs(60);
		let mut lazy = LazyTranscriber::new("echo", load, Some(idle));
		lazy.warm().unwrap();
		let start = Instant::now();
		// Not yet: it says when to look again.
		assert!(lazy.unload_idle(start).is_some());
		assert!(lazy.is_loaded());
		assert_eq!(lazy.unload_idle(start + idle * 2), None);
		assert!(!lazy.is_loaded());
		// Nothing loaded, nothing to look at again.
		assert_eq!(lazy.unload_idle(start + idle * 3), None);
		lazy.transcribe(&[0.0]).unwrap();
		assert_eq!(calls.load(Ordering::Relaxed), 2);
		assert_eq!(lazy.loads(), 2);
	}

	#[test]
	fn no_idle_time_keeps_it_loaded() {
		let (load, _) = counting(false);
		let mut lazy = LazyTranscriber::new("echo", load, None);
		lazy.warm().unwrap();
		assert_eq!(lazy.unload_idle(Instant::now() + Duration::from_secs(86_400)), None);
		assert!(lazy.is_loaded());
	}

	#[test]
	fn a_failed_load_is_not_retried_straight_away() {
		let (load, calls) = counting(true);
		let mut lazy = LazyTranscriber::new("broken", load, None);
		assert!(lazy.warm().is_err());
		assert!(lazy.transcribe(&[0.0]).is_err());
		assert!(lazy.transcribe(&[0.0]).is_err());
		assert_eq!(calls.load(Ordering::Relaxed), 1);
	}
}
