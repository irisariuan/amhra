//! One wake model and one recogniser shared by several sidecars.
//!
//! ```text
//!  helper sidecar ─┐  spot / transcribe   ┌──────────────────────────────┐
//!  helper sidecar ─┼──── unix socket ────▶│ amhra-sidecar --model-server │
//!  helper sidecar ─┘                      │  wake model · recogniser     │
//!                                         └──────────────────────────────┘
//! ```
//!
//! Each helper bot has a sidecar of its own, and each would otherwise load
//! its own copy of the models. The recogniser is the big one (about 1GB for
//! Qwen3-ASR), so the fleet can run one model server and point the helpers'
//! sidecars at it: [`RemoteTranscriber`] stands in for the recogniser and
//! [`RemoteSpotter`] for the wake word, behind the same traits, so the gate
//! and the engine do not know the difference. The VAD stays in each sidecar:
//! it is small, and it runs only after a wake.
//!
//! A frame is a `u32` big-endian length and that much JSON, then a `u32`
//! big-endian count and that many `f32` little-endian samples (often none).
//! Every request gets exactly one reply. A spotter is one connection, so its
//! stream state lives with that connection on the server and goes when it
//! closes; the recogniser is one connection per sidecar, served one window at
//! a time, as a sidecar's own recogniser thread would.

use std::io::{self, BufReader, BufWriter, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::{Detection, ModelError, Models, NearMiss, Spotter, Transcriber, Transcript, Vad};

/// The most samples one frame may carry: a minute at 16 kHz, well past the
/// longest window the gate keeps.
const MAX_SAMPLES: usize = 16_000 * 60;
/// The most JSON one frame may carry.
const MAX_HEADER: usize = 64 * 1024;
/// How long a spotter waits for an answer before counting the server gone.
/// Spotting runs every 20ms per speaker: a server this slow is no use.
const SPOT_TIMEOUT: Duration = Duration::from_secs(2);
/// How long a recogniser waits: a load of the big model can take seconds.
const TRANSCRIBE_TIMEOUT: Duration = Duration::from_secs(60);
/// After losing the server, how long before trying it again.
const RECONNECT_AFTER: Duration = Duration::from_secs(1);
/// How often the server asks its recogniser whether to let go of the model.
const IDLE_CHECK: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Request {
	/// Feed the connection's spotter.
	Spot,
	/// Forget what the connection's spotter has heard.
	Reset,
	/// Recognise the samples.
	Transcribe {
		mode: Mode,
		language: Option<String>,
		hint: Option<WireTranscript>,
	},
	/// Load the recogniser now.
	Warm,
	/// Only ask whether it is loaded.
	Loaded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Mode {
	Plain,
	In,
	Partial,
	Hinted,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct WireTranscript {
	text: String,
	lang: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	error: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	transcript: Option<WireTranscript>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	detection: Option<(String, usize)>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	near_miss: Option<(f32, usize)>,
	/// Whether the recogniser is loaded, after this request.
	#[serde(default)]
	loaded: bool,
}

fn write_message<W: Write, T: Serialize>(out: &mut W, header: &T, samples: &[f32]) -> io::Result<()> {
	let json = serde_json::to_vec(header).map_err(io::Error::other)?;
	out.write_all(&u32::try_from(json.len()).map_err(io::Error::other)?.to_be_bytes())?;
	out.write_all(&json)?;
	out.write_all(&u32::try_from(samples.len()).map_err(io::Error::other)?.to_be_bytes())?;
	let mut bytes = Vec::with_capacity(samples.len() * 4);
	for sample in samples {
		bytes.extend_from_slice(&sample.to_le_bytes());
	}
	out.write_all(&bytes)?;
	out.flush()
}

fn read_message<R: Read, T: for<'de> Deserialize<'de>>(input: &mut R, samples: &mut Vec<f32>) -> io::Result<T> {
	let mut length = [0u8; 4];
	input.read_exact(&mut length)?;
	let length = u32::from_be_bytes(length) as usize;
	if length > MAX_HEADER {
		return Err(io::Error::new(io::ErrorKind::InvalidData, "header too long"));
	}
	let mut json = vec![0u8; length];
	input.read_exact(&mut json)?;
	let header = serde_json::from_slice(&json).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
	let mut count = [0u8; 4];
	input.read_exact(&mut count)?;
	let count = u32::from_be_bytes(count) as usize;
	if count > MAX_SAMPLES {
		return Err(io::Error::new(io::ErrorKind::InvalidData, "too many samples"));
	}
	let mut bytes = vec![0u8; count * 4];
	input.read_exact(&mut bytes)?;
	samples.clear();
	let (whole, _) = bytes.as_chunks::<4>();
	samples.extend(whole.iter().map(|b| f32::from_le_bytes(*b)));
	Ok(header)
}

/// What the server shares. Either may be absent: a pool of only the
/// recogniser, or only the wake word.
pub struct Shared {
	pub models: Option<Arc<dyn Models>>,
	pub recogniser: Option<Mutex<Box<dyn Transcriber>>>,
}

/// Serve the shared models on `path` until the process exits. Each
/// connection gets a thread of its own.
pub fn serve(path: &Path, shared: Shared) -> io::Result<()> {
	// A socket left by a server that died would refuse the bind.
	let _ = std::fs::remove_file(path);
	let listener = UnixListener::bind(path)?;
	serve_on(listener, Arc::new(shared))
}

fn serve_on(listener: UnixListener, shared: Arc<Shared>) -> io::Result<()> {
	if shared.recogniser.is_some() {
		let shared = Arc::clone(&shared);
		std::thread::spawn(move || {
			loop {
				std::thread::sleep(IDLE_CHECK);
				if let Some(recogniser) = &shared.recogniser
					&& let Ok(mut recogniser) = recogniser.lock()
				{
					recogniser.unload_idle(Instant::now());
				}
			}
		});
	}
	for stream in listener.incoming() {
		let stream = match stream {
			Ok(stream) => stream,
			Err(error) => {
				eprintln!("model server: accept failed: {error}");
				continue;
			}
		};
		let shared = Arc::clone(&shared);
		std::thread::spawn(move || {
			if let Err(error) = serve_one(stream, &shared)
				&& error.kind() != io::ErrorKind::UnexpectedEof
			{
				eprintln!("model server: a connection ended: {error}");
			}
		});
	}
	Ok(())
}

fn serve_one(stream: UnixStream, shared: &Shared) -> io::Result<()> {
	let mut input = BufReader::new(stream.try_clone()?);
	let mut output = BufWriter::new(stream);
	let mut samples = Vec::new();
	let mut spotter: Option<Box<dyn Spotter>> = None;
	loop {
		let request: Request = read_message(&mut input, &mut samples)?;
		let reply = answer(shared, &mut spotter, request, &samples);
		write_message(&mut output, &reply, &[])?;
	}
}

fn answer(shared: &Shared, spotter: &mut Option<Box<dyn Spotter>>, request: Request, samples: &[f32]) -> Reply {
	let failed = |error: String| Reply { error: Some(error), ..Reply::default() };
	match request {
		Request::Spot | Request::Reset => {
			let Some(models) = &shared.models else { return failed("this server has no wake model".into()) };
			if spotter.is_none() {
				match models.spotter() {
					Ok(made) => *spotter = Some(made),
					Err(error) => return failed(error.to_string()),
				}
			}
			let Some(spotter) = spotter.as_mut() else { return failed("no spotter".into()) };
			if request == Request::Reset {
				spotter.reset();
				return Reply::default();
			}
			let detection = spotter.accept(samples);
			let near_miss = if detection.is_none() { spotter.near_miss() } else { None };
			Reply {
				detection: detection.map(|found| (found.keyword, found.lag)),
				near_miss: near_miss.map(|near| (near.score, near.lag)),
				..Reply::default()
			}
		}
		Request::Transcribe { mode, language, hint } => {
			let Some(recogniser) = &shared.recogniser else { return failed("this server has no recogniser".into()) };
			let Ok(mut recogniser) = recogniser.lock() else { return failed("the recogniser is poisoned".into()) };
			let language = language.as_deref();
			let hint = hint.map(|hint| Transcript { text: hint.text, lang: hint.lang });
			let result = match mode {
				Mode::Plain => recogniser.transcribe(samples),
				Mode::In => recogniser.transcribe_in(samples, language),
				Mode::Partial => recogniser.transcribe_partial(samples, language),
				Mode::Hinted => recogniser.transcribe_hinted(samples, language, hint.as_ref()),
			};
			let loaded = recogniser.is_loaded();
			match result {
				Ok(heard) => Reply {
					transcript: Some(WireTranscript { text: heard.text, lang: heard.lang }),
					loaded,
					..Reply::default()
				},
				Err(error) => Reply { error: Some(error.to_string()), loaded, ..Reply::default() },
			}
		}
		Request::Warm | Request::Loaded => {
			let Some(recogniser) = &shared.recogniser else { return failed("this server has no recogniser".into()) };
			let Ok(mut recogniser) = recogniser.lock() else { return failed("the recogniser is poisoned".into()) };
			let warmed = if request == Request::Warm { recogniser.warm().err().map(|error| error.to_string()) } else { None };
			Reply { error: warmed, loaded: recogniser.is_loaded(), ..Reply::default() }
		}
	}
}

/// A connection to the model server, made again after it is lost.
struct Link {
	path: PathBuf,
	timeout: Duration,
	stream: Option<(BufReader<UnixStream>, BufWriter<UnixStream>)>,
	/// Not before this, after a failure.
	retry_at: Option<Instant>,
	samples: Vec<f32>,
}

impl Link {
	fn new(path: PathBuf, timeout: Duration) -> Self {
		Self { path, timeout, stream: None, retry_at: None, samples: Vec::new() }
	}

	fn ask(&mut self, request: &Request, samples: &[f32]) -> io::Result<Reply> {
		if self.stream.is_none() {
			if let Some(at) = self.retry_at
				&& Instant::now() < at
			{
				return Err(io::Error::new(io::ErrorKind::NotConnected, "the model server is not answering"));
			}
			match self.connect() {
				Ok(stream) => self.stream = Some(stream),
				Err(error) => {
					self.retry_at = Some(Instant::now() + RECONNECT_AFTER);
					return Err(error);
				}
			}
		}
		let result = (|| {
			let (input, output) = self.stream.as_mut().ok_or_else(|| io::Error::from(io::ErrorKind::NotConnected))?;
			write_message(output, request, samples)?;
			read_message::<_, Reply>(input, &mut self.samples)
		})();
		if result.is_err() {
			self.stream = None;
			self.retry_at = Some(Instant::now() + RECONNECT_AFTER);
		}
		result
	}

	fn connect(&self) -> io::Result<(BufReader<UnixStream>, BufWriter<UnixStream>)> {
		let stream = UnixStream::connect(&self.path)?;
		stream.set_read_timeout(Some(self.timeout))?;
		stream.set_write_timeout(Some(self.timeout))?;
		Ok((BufReader::new(stream.try_clone()?), BufWriter::new(stream)))
	}
}

/// The wake word, heard by the model server. One per speaker, as any spotter.
pub struct RemoteSpotter {
	link: Link,
	near_miss: Option<NearMiss>,
	/// The server was lost: said once, not every 20ms.
	reported: bool,
}

impl RemoteSpotter {
	pub fn new(path: PathBuf) -> Self {
		Self { link: Link::new(path, SPOT_TIMEOUT), near_miss: None, reported: false }
	}

	fn lost(&mut self, error: &dyn std::fmt::Display) {
		if !self.reported {
			eprintln!("voice commands: the shared wake model is not answering: {error}");
			self.reported = true;
		}
	}
}

impl Spotter for RemoteSpotter {
	fn accept(&mut self, samples: &[f32]) -> Option<Detection> {
		self.near_miss = None;
		match self.link.ask(&Request::Spot, samples) {
			Ok(reply) => {
				if let Some(error) = reply.error {
					self.lost(&error);
					return None;
				}
				self.reported = false;
				self.near_miss = reply.near_miss.map(|(score, lag)| NearMiss { score, lag });
				reply.detection.map(|(keyword, lag)| Detection { keyword, lag })
			}
			Err(error) => {
				self.lost(&error);
				None
			}
		}
	}

	fn near_miss(&mut self) -> Option<NearMiss> {
		self.near_miss.take()
	}

	fn reset(&mut self) {
		let _ = self.link.ask(&Request::Reset, &[]);
	}
}

/// Models for a sidecar whose wake word is heard by the model server: the
/// spotter is remote, the VAD its own.
pub struct PooledWake {
	pub path: PathBuf,
	/// Gives the VAD. Its own spotter, if it has one, goes unused.
	pub local: Arc<dyn Models>,
}

impl Models for PooledWake {
	fn spotter(&self) -> Result<Box<dyn Spotter>, ModelError> {
		Ok(Box::new(RemoteSpotter::new(self.path.clone())))
	}

	fn vad(&self) -> Result<Box<dyn Vad>, ModelError> {
		self.local.vad()
	}
}

/// The recogniser, run by the model server.
pub struct RemoteTranscriber {
	link: Link,
	loaded: bool,
}

impl RemoteTranscriber {
	pub fn new(path: PathBuf) -> Self {
		Self { link: Link::new(path, TRANSCRIBE_TIMEOUT), loaded: false }
	}

	fn run(&mut self, request: Request, samples: &[f32]) -> Result<Reply, ModelError> {
		let reply = self
			.link
			.ask(&request, samples)
			.map_err(|error| ModelError::Recognition(format!("the shared recogniser is not answering: {error}")))?;
		self.loaded = reply.loaded;
		Ok(reply)
	}

	fn transcribe_by(
		&mut self,
		mode: Mode,
		samples: &[f32],
		language: Option<&str>,
		hint: Option<&Transcript>,
	) -> Result<Transcript, ModelError> {
		let hint = hint.map(|hint| WireTranscript { text: hint.text.clone(), lang: hint.lang.clone() });
		let reply = self.run(Request::Transcribe { mode, language: language.map(str::to_owned), hint }, samples)?;
		if let Some(error) = reply.error {
			return Err(ModelError::Recognition(error));
		}
		let heard = reply.transcript.ok_or_else(|| ModelError::Recognition("the shared recogniser sent nothing".into()))?;
		Ok(Transcript { text: heard.text, lang: heard.lang })
	}
}

impl Transcriber for RemoteTranscriber {
	fn transcribe(&mut self, samples: &[f32]) -> Result<Transcript, ModelError> {
		self.transcribe_by(Mode::Plain, samples, None, None)
	}

	fn transcribe_in(&mut self, samples: &[f32], language: Option<&str>) -> Result<Transcript, ModelError> {
		self.transcribe_by(Mode::In, samples, language, None)
	}

	fn transcribe_partial(&mut self, samples: &[f32], language: Option<&str>) -> Result<Transcript, ModelError> {
		self.transcribe_by(Mode::Partial, samples, language, None)
	}

	fn transcribe_hinted(
		&mut self,
		samples: &[f32],
		language: Option<&str>,
		hint: Option<&Transcript>,
	) -> Result<Transcript, ModelError> {
		self.transcribe_by(Mode::Hinted, samples, language, hint)
	}

	fn warm(&mut self) -> Result<(), ModelError> {
		let reply = self.run(Request::Warm, &[])?;
		match reply.error {
			Some(error) => Err(ModelError::Load { what: "the shared recogniser", reason: error }),
			None => Ok(()),
		}
	}

	/// As last reported: asking every time would cost a round trip per event.
	fn is_loaded(&self) -> bool {
		self.loaded
	}

	/// The server lets go of its own model; the engine is asked back in a
	/// while so it learns when that happened.
	fn unload_idle(&mut self, now: Instant) -> Option<Instant> {
		if let Ok(reply) = self.run(Request::Loaded, &[]) {
			self.loaded = reply.loaded;
		}
		self.loaded.then(|| now + IDLE_CHECK)
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::sync::atomic::{AtomicU32, Ordering};

	/// Wakes on any frame louder than 0.5, and says how loud a quiet one was.
	struct LoudSpotter;
	impl Spotter for LoudSpotter {
		fn accept(&mut self, samples: &[f32]) -> Option<Detection> {
			samples.iter().any(|s| *s > 0.5).then(|| Detection { keyword: "AMHRA".into(), lag: samples.len() })
		}
		fn near_miss(&mut self) -> Option<NearMiss> {
			Some(NearMiss { score: 0.3, lag: 7 })
		}
		fn reset(&mut self) {}
	}

	struct NoVad;
	impl Vad for NoVad {
		fn accept(&mut self, _: &[f32]) -> bool {
			false
		}
		fn reset(&mut self) {}
	}

	struct FakeModels(Arc<AtomicU32>);
	impl Models for FakeModels {
		fn spotter(&self) -> Result<Box<dyn Spotter>, ModelError> {
			self.0.fetch_add(1, Ordering::SeqCst);
			Ok(Box::new(LoudSpotter))
		}
		fn vad(&self) -> Result<Box<dyn Vad>, ModelError> {
			Ok(Box::new(NoVad))
		}
	}

	/// Says how many samples it heard, in what language, and whether it was hinted.
	struct Counting {
		loaded: bool,
	}
	impl Transcriber for Counting {
		fn transcribe(&mut self, samples: &[f32]) -> Result<Transcript, ModelError> {
			self.loaded = true;
			Ok(Transcript { text: format!("{} samples", samples.len()), lang: None })
		}
		fn transcribe_in(&mut self, samples: &[f32], language: Option<&str>) -> Result<Transcript, ModelError> {
			self.loaded = true;
			Ok(Transcript { text: format!("{} samples", samples.len()), lang: language.map(str::to_owned) })
		}
		fn transcribe_hinted(
			&mut self,
			samples: &[f32],
			language: Option<&str>,
			hint: Option<&Transcript>,
		) -> Result<Transcript, ModelError> {
			let mut heard = self.transcribe_in(samples, language)?;
			if let Some(hint) = hint {
				heard.text = format!("{} after {}", heard.text, hint.text);
			}
			Ok(heard)
		}
		fn is_loaded(&self) -> bool {
			self.loaded
		}
	}

	fn server(models: bool, recogniser: bool) -> (PathBuf, Arc<AtomicU32>) {
		let made = Arc::new(AtomicU32::new(0));
		let dir = std::env::temp_dir().join(format!("amhra-pool-test-{}-{}", std::process::id(), rand_suffix()));
		std::fs::create_dir_all(&dir).unwrap();
		let path = dir.join("models.sock");
		let listener = UnixListener::bind(&path).unwrap();
		let shared = Shared {
			models: models.then(|| Arc::new(FakeModels(Arc::clone(&made))) as Arc<dyn Models>),
			recogniser: recogniser.then(|| Mutex::new(Box::new(Counting { loaded: false }) as Box<dyn Transcriber>)),
		};
		std::thread::spawn(move || serve_on(listener, Arc::new(shared)));
		(path, made)
	}

	fn rand_suffix() -> u128 {
		std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
	}

	#[test]
	fn a_remote_spotter_wakes_and_reports_near_misses_through_the_server() {
		let (path, made) = server(true, false);
		let mut spotter = RemoteSpotter::new(path.clone());
		assert_eq!(spotter.accept(&[0.1; 320]), None);
		assert_eq!(spotter.near_miss(), Some(NearMiss { score: 0.3, lag: 7 }));
		assert_eq!(spotter.accept(&[0.9; 320]), Some(Detection { keyword: "AMHRA".into(), lag: 320 }));
		// Each speaker is a stream of its own on the server.
		let mut other = RemoteSpotter::new(path);
		other.reset();
		assert_eq!(made.load(Ordering::SeqCst), 2);
	}

	#[test]
	fn a_remote_recogniser_passes_the_language_and_hint_and_learns_it_is_loaded() {
		let (path, _) = server(false, true);
		let mut recogniser = RemoteTranscriber::new(path);
		assert!(!recogniser.is_loaded());
		recogniser.warm().unwrap();
		let heard = recogniser.transcribe_in(&[0.0; 1600], Some("ja")).unwrap();
		assert_eq!(heard, Transcript { text: "1600 samples".into(), lang: Some("ja".into()) });
		assert!(recogniser.is_loaded());
		let hint = Transcript { text: "skip".into(), lang: None };
		let heard = recogniser.transcribe_hinted(&[0.0; 10], None, Some(&hint)).unwrap();
		assert_eq!(heard.text, "10 samples after skip");
	}

	#[test]
	fn a_server_without_the_model_asked_for_says_so() {
		let (path, _) = server(false, true);
		let mut spotter = RemoteSpotter::new(path);
		assert_eq!(spotter.accept(&[0.9; 320]), None);
	}

	#[test]
	fn no_server_is_an_error_not_a_hang() {
		let path = std::env::temp_dir().join("amhra-pool-test-nobody-here.sock");
		let mut recogniser = RemoteTranscriber::new(path.clone());
		assert!(recogniser.transcribe(&[0.0; 10]).is_err());
		let mut spotter = RemoteSpotter::new(path);
		assert_eq!(spotter.accept(&[0.9; 320]), None);
	}
}
