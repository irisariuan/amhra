//! The threads: a gate thread per guild, one recogniser for the process.
//!
//! ```text
//! listen-<guild> ──try_send──▶ gate-<guild> ──try_send──▶ recogniser ──▶ report
//!   (receive)       ≤ 500        (spotter, VAD)   ≤ 4      (Qwen3-ASR)
//! ```
//!
//! The recogniser is shared because its model is up to a gigabyte and a
//! command takes it a fraction of a second; one copy serves every guild.
//! The spotter is shared the same way, but its per-speaker state is not, and
//! that state lives on the gate thread of the guild the speaker is in.
//!
//! Both queues drop rather than block. The receive thread must keep reading
//! its socket whatever happens downstream, and a command that waited behind a
//! backlog would be acted on long after the user gave up on it.
//!
//! The recogniser has two more jobs, both only when the bot asks. It takes down
//! what someone is still saying, for a member who asked to see their words, at
//! most every [`PARTIAL_EVERY_MS`] and only while it has nothing else to do, so
//! a partial never costs anyone's command its place. And it keeps each command's
//! window for [`KEEP_WINDOW`], or until the bot has read it, so the bot can have
//! it heard again in another language: the recogniser's guess is the likeliest
//! thing to be wrong in a short command, and hearing it again takes no second
//! model in memory.
//!
//! The recogniser's model need not be loaded (see [`super::lazy`]). It is
//! asked for when a guild starts listening, and again on a wake word if it
//! has been let go since, so it loads while the person is still saying their
//! command; the recogniser lets it go once it has gone unused long enough.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::gate::{GateConfig, GateEvent};
use super::speakers::Speakers;
use super::{Models, Transcriber, milliseconds, samples};
use crate::listen::{Heard, VoiceSink};

/// Frames queued for a guild's gate thread: two seconds of five people.
const FRAME_QUEUE: usize = 500;
/// Windows queued for the recogniser. More than this waiting means it is
/// already seconds behind.
const JOB_QUEUE: usize = 4;
/// How often the gate thread wakes when nothing arrives, to fill silence.
const TICK: Duration = Duration::from_millis(20);
/// How often dropped frames are reported, when there are any.
const REPORT_DROPS_EVERY: Duration = Duration::from_secs(10);
/// Both threads only call into the models; neither recurses.
const STACK_SIZE: usize = 2 * 1024 * 1024;
/// How much more someone has to say before what they have said so far is taken
/// down again. Discord allows one edit a second, and the bot makes one of each.
pub const PARTIAL_EVERY_MS: u32 = 1000;
/// How long a command's window is kept to be heard again, at most. The bot asks
/// within seconds or not at all.
const KEEP_WINDOW: Duration = Duration::from_secs(30);

/// What stands in for the wake word when someone is listened to again after
/// the bot answered them (see [`Engine::follow_up`]).
pub const FOLLOW_UP: &str = "FOLLOW-UP";

/// What the pipeline has to say. The sidecar turns `Utterance` into a protocol
/// event and logs the rest; the examples print all of it.
#[derive(Debug, Clone, PartialEq)]
pub enum Notice {
	/// Someone said the wake word.
	Woke { guild_id: String, user_id: u64, keyword: String },
	/// The audio the wake word was heard in, when the gate was asked for it.
	Name { guild_id: String, user_id: u64, keyword: String, samples: Vec<f32> },
	/// The audio of a near miss the same speaker had `before_ms` before the
	/// name that woke it, as the gate hands it out. Follows `Name`.
	NearMiss { guild_id: String, user_id: u64, samples: Vec<f32>, score: f32, before_ms: u32 },
	/// …and then nothing.
	TimedOut { guild_id: String, user_id: u64, keyword: String },
	/// What they have said so far, while they are still saying it, for a member
	/// whose words were asked for ([`Engine::stream_transcript`]).
	Partial { guild_id: String, user_id: u64, text: String },
	/// Their last command heard again ([`Engine::retranscribe`]). `None` if it
	/// has gone, or nothing could be made of it this time.
	Retranscribed { guild_id: String, user_id: u64, text: Option<String>, lang: Option<String> },
	/// What followed it has been taken down and is being recognised. An
	/// `Utterance` or `Unintelligible` follows, unless it was dropped.
	Captured { guild_id: String, user_id: u64, keyword: String },
	/// A command, as text.
	Utterance {
		guild_id: String,
		user_id: u64,
		keyword: String,
		text: String,
		lang: Option<String>,
		/// From the end of their speech to the text being ready. Includes the
		/// silence that had to pass before the command counted as finished.
		latency_ms: u32,
		/// The recogniser's share of that.
		recognition_ms: u32,
		/// Length of the window recognised.
		audio_ms: u32,
	},
	/// Speech after the name that the recogniser made nothing of, or failed
	/// on (reported as `Failed` first).
	Unintelligible { guild_id: String, user_id: u64, keyword: String },
	/// What the bot made of their last `Utterance`: whether it found a
	/// command in it. Passed on from the bot by [`Engine::understood`].
	Understood { guild_id: String, user_id: u64, command: bool },
	/// Work shed because a queue was full.
	Dropped { guild_id: String, what: &'static str, count: u64 },
	Failed { guild_id: String, message: String },
}

pub type Report = Arc<dyn Fn(Notice) + Send + Sync>;

struct Job {
	guild_id: String,
	user_id: u64,
	keyword: String,
	samples: Vec<f32>,
	/// When they stopped talking, as best the gate can tell.
	speech_ended: Instant,
	/// What they chose to be heard in, if they did.
	language: Option<String>,
}

/// What the recogniser thread is given to do.
enum Work {
	Command(Job),
	Partial { guild_id: String, user_id: u64, samples: Vec<f32>, language: Option<String> },
	Again { guild_id: String, user_id: u64, language: Option<String> },
	Forget { guild_id: String, user_id: u64 },
	/// Someone said the wake word: have the model ready for their command.
	Warm,
}

/// The way to the recogniser thread, counting what it has yet to finish.
#[derive(Clone)]
struct Queue {
	work: SyncSender<Work>,
	unfinished: Arc<AtomicUsize>,
	/// The language each member chose to be heard in.
	languages: Arc<Mutex<HashMap<u64, String>>>,
	/// Whether the recogniser's model is loaded, as the recogniser thread
	/// last saw it, so joining a call asks for it only when it is not.
	ready: Arc<AtomicBool>,
	/// Whether a warm-up is queued or running, so only one waits at a time.
	warming: Arc<AtomicBool>,
}

impl Queue {
	fn language(&self, user_id: u64) -> Option<String> {
		self.languages.lock().ok()?.get(&user_id).cloned()
	}

	// Handed straight back to the one caller that looks, never carried further.
	#[allow(clippy::result_large_err)]
	fn offer(&self, work: Work) -> Result<(), TrySendError<Work>> {
		self.unfinished.fetch_add(1, Ordering::Relaxed);
		self.work.try_send(work).inspect_err(|_| {
			self.unfinished.fetch_sub(1, Ordering::Relaxed);
		})
	}

	fn idle(&self) -> bool {
		self.unfinished.load(Ordering::Relaxed) == 0
	}
}

/// Voice commands for the whole process.
pub struct Engine {
	models: Arc<dyn Models>,
	/// What new gates start with; see [`Engine::set_config`].
	config: Mutex<GateConfig>,
	queue: Queue,
	report: Report,
	/// Each listening guild's gate thread, for [`Engine::follow_up`] and
	/// [`Engine::set_config`]. A guild whose call ended keeps its entry until
	/// it is replaced: sending to it fails, harmlessly.
	controls: Mutex<HashMap<String, Sender<Control>>>,
}

/// What a gate thread is told besides the audio.
enum Control {
	/// Listen to this member again without the name.
	FollowUp(u64),
	/// New timings for everyone in the guild.
	Config(GateConfig),
	/// Take down what this member says as they say it, until their command ends.
	Stream(u64),
}

impl Engine {
	/// Start the recogniser thread. It runs until the engine and every gate
	/// thread started from it are gone.
	pub fn start(
		models: Arc<dyn Models>,
		transcriber: Box<dyn Transcriber>,
		config: GateConfig,
		report: Report,
	) -> std::io::Result<Self> {
		let (work, inbox) = std::sync::mpsc::sync_channel(JOB_QUEUE);
		let ready = Arc::new(AtomicBool::new(transcriber.is_loaded()));
		let warming = Arc::new(AtomicBool::new(false));
		let queue = Queue {
			work,
			unfinished: Arc::default(),
			languages: Arc::default(),
			ready: Arc::clone(&ready),
			warming: Arc::clone(&warming),
		};
		let thread_report = Arc::clone(&report);
		let unfinished = Arc::clone(&queue.unfinished);
		std::thread::Builder::new()
			.name("recogniser".to_owned())
			.stack_size(STACK_SIZE)
			.spawn(move || recognise(inbox, transcriber, thread_report, unfinished, ready, warming))?;
		Ok(Self { models, config: Mutex::new(config), queue, report, controls: Mutex::default() })
	}

	/// Start gating one guild's voice. Hand the returned sink to the receive
	/// thread; when it is dropped, the gate thread ends.
	pub fn listen(&self, guild_id: &str) -> std::io::Result<VoiceSink> {
		let (frames, inbox) = std::sync::mpsc::sync_channel(FRAME_QUEUE);
		let (control, controls) = std::sync::mpsc::channel();
		let dropped = Arc::new(AtomicU64::new(0));
		let gate = GateThread {
			guild_id: guild_id.to_owned(),
			speakers: Speakers::new(Arc::clone(&self.models), self.config()),
			queue: self.queue.clone(),
			report: Arc::clone(&self.report),
			dropped: Arc::clone(&dropped),
		};
		std::thread::Builder::new()
			.name(format!("gate-{guild_id}"))
			.stack_size(STACK_SIZE)
			.spawn(move || gate.run(inbox, controls))?;
		if let Ok(mut map) = self.controls.lock() {
			map.insert(guild_id.to_owned(), control);
		}
		// Someone in a call with the bot may speak to it at any moment, and
		// loading takes longer than saying a command, so it starts now.
		if !self.queue.ready.load(Ordering::Relaxed)
			&& !self.queue.warming.swap(true, Ordering::Relaxed)
			&& self.queue.offer(Work::Warm).is_err()
		{
			self.queue.warming.store(false, Ordering::Relaxed);
		}

		Ok(Box::new(move |heard| {
			if let Err(TrySendError::Full(_)) = frames.try_send(heard) {
				dropped.fetch_add(1, Ordering::Relaxed);
			}
		}))
	}

	/// Listen to `user_id` in `guild_id` again, without waiting for the name:
	/// the bot has answered them and they may answer back. Never blocks, so
	/// the audio thread may call it.
	pub fn follow_up(&self, guild_id: &str, user_id: u64) {
		if let Some(gate) = self.controls.lock().ok().and_then(|map| map.get(guild_id).cloned()) {
			let _ = gate.send(Control::FollowUp(user_id));
		}
	}

	/// The bot has read what `user_id` said after the name, and found a
	/// command in it or not: reported on, for labelling the wake, and its window
	/// is no longer kept.
	pub fn understood(&self, guild_id: &str, user_id: u64, command: bool) {
		(self.report)(Notice::Understood { guild_id: guild_id.to_owned(), user_id, command });
		// If the queue is full it goes when its time is up instead.
		let _ = self.queue.offer(Work::Forget { guild_id: guild_id.to_owned(), user_id });
	}

	/// What `user_id` is to be heard in from now on, or `None` to guess, where
	/// the recogniser can be told (see [`Transcriber::transcribe_in`]).
	pub fn set_language(&self, user_id: u64, language: Option<String>) {
		if let Ok(mut languages) = self.queue.languages.lock() {
			match language {
				Some(language) => languages.insert(user_id, language),
				None => languages.remove(&user_id),
			};
		}
	}

	/// Report what `user_id` says as they say it, until their command ends.
	/// Nothing, if they have no command open by the time this arrives.
	pub fn stream_transcript(&self, guild_id: &str, user_id: u64) {
		if let Some(gate) = self.controls.lock().ok().and_then(|map| map.get(guild_id).cloned()) {
			let _ = gate.send(Control::Stream(user_id));
		}
	}

	/// Hear the last command of `user_id` again, in `language` if the recogniser
	/// can be told one. Always answered with a [`Notice::Retranscribed`].
	pub fn retranscribe(&self, guild_id: &str, user_id: u64, language: Option<String>) {
		let work = Work::Again { guild_id: guild_id.to_owned(), user_id, language };
		if self.queue.offer(work).is_err() {
			(self.report)(Notice::Retranscribed { guild_id: guild_id.to_owned(), user_id, text: None, lang: None });
		}
	}

	/// The timings gates start with now.
	pub fn config(&self) -> GateConfig {
		self.config.lock().map(|config| *config).unwrap_or_default()
	}

	/// Change the timings: for every guild listening now, commands already
	/// open included (see [`super::gate::Gate::set_config`]), and every one
	/// that starts listening later.
	pub fn set_config(&self, config: GateConfig) {
		if let Ok(mut current) = self.config.lock() {
			*current = config;
		}
		if let Ok(mut map) = self.controls.lock() {
			// A call that ended has no thread to tell, nor any need of it.
			map.retain(|_, gate| gate.send(Control::Config(config)).is_ok());
		}
	}
}

struct GateThread {
	guild_id: String,
	speakers: Speakers,
	queue: Queue,
	report: Report,
	/// Counted by the sink, on the receive thread.
	dropped: Arc<AtomicU64>,
}

impl GateThread {
	fn run(mut self, inbox: Receiver<Heard>, controls: Receiver<Control>) {
		let mut reported_drops = 0;
		let mut last_drop_report = Instant::now();
		let mut model_failed = false;

		loop {
			let heard = match inbox.recv_timeout(TICK) {
				Ok(heard) => Some(heard),
				Err(RecvTimeoutError::Timeout) => None,
				// The receive thread, and with it the call, is gone.
				Err(RecvTimeoutError::Disconnected) => return,
			};
			let now = Instant::now();
			let Self { guild_id, speakers, queue, report, .. } = &mut self;
			let mut handle = |user_id, event| handle(guild_id, queue, report, user_id, event, now);

			match heard {
				Some(Heard::Voice(frame)) => {
					if let Err(error) = speakers.frame(frame.user_id, &frame.pcm, now, &mut handle)
						&& !model_failed
					{
						// Every frame would fail the same way; say so once.
						model_failed = true;
						report(Notice::Failed { guild_id: guild_id.clone(), message: error.to_string() });
					}
				}
				Some(Heard::Left { user_id }) => speakers.left(user_id),
				None => {}
			}
			while let Ok(control) = controls.try_recv() {
				match control {
					Control::FollowUp(user_id) => {
						if let Err(error) = speakers.follow_up(user_id, FOLLOW_UP, now, &mut handle) {
							report(Notice::Failed { guild_id: guild_id.clone(), message: error.to_string() });
						}
					}
					Control::Config(config) => speakers.set_config(config),
					Control::Stream(user_id) => speakers.stream(user_id),
				}
			}
			speakers.tick(now, &mut handle);
			speakers.partials(samples(PARTIAL_EVERY_MS), &mut |user_id, window| {
				queue.idle()
					&& queue
						.offer(Work::Partial {
							guild_id: guild_id.clone(),
							user_id,
							samples: window.to_vec(),
							language: queue.language(user_id),
						})
						.is_ok()
			});

			if now.duration_since(last_drop_report) >= REPORT_DROPS_EVERY {
				let dropped = self.dropped.load(Ordering::Relaxed);
				if dropped > reported_drops {
					(self.report)(Notice::Dropped {
						guild_id: self.guild_id.clone(),
						what: "frames",
						count: dropped - reported_drops,
					});
					reported_drops = dropped;
				}
				last_drop_report = now;
			}
		}
	}
}

fn handle(
	guild_id: &str,
	queue: &Queue,
	report: &Report,
	user_id: u64,
	event: GateEvent,
	now: Instant,
) {
	let guild_id = guild_id.to_owned();
	match event {
		GateEvent::Woke { keyword } => {
			// Loading takes about as long as saying a command, so it starts
			// now. If the queue is full, the command loads it instead. A model
			// already loaded is kept from being let go before the command.
			if !queue.warming.swap(true, Ordering::Relaxed)
				&& queue.offer(Work::Warm).is_err()
			{
				queue.warming.store(false, Ordering::Relaxed);
			}
			report(Notice::Woke { guild_id, user_id, keyword })
		}
		GateEvent::TimedOut { keyword } => report(Notice::TimedOut { guild_id, user_id, keyword }),
		GateEvent::Name { keyword, samples } => {
			report(Notice::Name { guild_id, user_id, keyword, samples })
		}
		GateEvent::NearMiss { samples, score, before, .. } => {
			report(Notice::NearMiss { guild_id, user_id, samples, score, before_ms: milliseconds(before) })
		}
		GateEvent::Captured(capture) => {
			let since = Duration::from_millis(milliseconds(capture.since_speech).into());
			let job = Job {
				guild_id: guild_id.clone(),
				user_id,
				keyword: capture.keyword,
				samples: capture.samples,
				speech_ended: now.checked_sub(since).unwrap_or(now),
				language: queue.language(user_id),
			};
			let keyword = job.keyword.clone();
			match queue.offer(Work::Command(job)) {
				Ok(()) => report(Notice::Captured { guild_id, user_id, keyword }),
				Err(TrySendError::Full(_)) => {
					report(Notice::Dropped { guild_id, what: "commands", count: 1 })
				}
				// The engine is shutting down.
				Err(TrySendError::Disconnected(_)) => {}
			}
		}
	}
}

fn recognise(
	inbox: Receiver<Work>,
	mut transcriber: Box<dyn Transcriber>,
	report: Report,
	unfinished: Arc<AtomicUsize>,
	ready: Arc<AtomicBool>,
	warming: Arc<AtomicBool>,
) {
	// The last command of each member, to hear again if the bot asks.
	let mut kept: HashMap<(String, u64), (Vec<f32>, Instant)> = HashMap::new();
	// When the model may next be let go, while it is held.
	let mut unload_at: Option<Instant> = None;
	loop {
		let wait = unload_at.map_or(KEEP_WINDOW, |at| at.saturating_duration_since(Instant::now()).min(KEEP_WINDOW));
		let work = match inbox.recv_timeout(wait) {
			Ok(work) => Some(work),
			Err(RecvTimeoutError::Timeout) => None,
			Err(RecvTimeoutError::Disconnected) => return,
		};
		kept.retain(|_, (_, at)| at.elapsed() < KEEP_WINDOW);
		let had_work = work.is_some();
		match work {
			Some(Work::Command(job)) => {
				if let Some(window) = recognise_command(job, transcriber.as_mut(), &report) {
					kept.insert(window.0, (window.1, Instant::now()));
				}
			}
			Some(Work::Partial { guild_id, user_id, samples, language }) => {
				// The whole command is recognised when it ends, and a failure is
				// reported then.
				if let Ok(transcript) = transcriber.transcribe_partial(&samples, language.as_deref()) {
					let text = transcript.text.trim();
					if !text.is_empty() {
						report(Notice::Partial { guild_id, user_id, text: text.to_owned() });
					}
				}
			}
			Some(Work::Again { guild_id, user_id, language }) => {
				let outcome = kept
					.get(&(guild_id.clone(), user_id))
					.map(|(samples, _)| transcriber.transcribe_in(samples, language.as_deref()));
				let heard = match outcome {
					Some(Ok(transcript)) if !transcript.text.trim().is_empty() => Some(transcript),
					Some(Err(error)) => {
						report(Notice::Failed { guild_id: guild_id.clone(), message: error.to_string() });
						None
					}
					_ => None,
				};
				let (text, lang) = heard.map_or((None, None), |heard| (Some(heard.text.trim().to_owned()), heard.lang));
				report(Notice::Retranscribed { guild_id, user_id, text, lang });
			}
			Some(Work::Forget { guild_id, user_id }) => {
				kept.remove(&(guild_id, user_id));
			}
			// A model that will not load is logged here, and reported to the
			// guild when its command meets the same error.
			Some(Work::Warm) => {
				let _ = transcriber.warm();
				warming.store(false, Ordering::Relaxed);
			}
			None => {}
		}
		if had_work {
			unfinished.fetch_sub(1, Ordering::Relaxed);
		}
		unload_at = transcriber.unload_idle(Instant::now());
		ready.store(transcriber.is_loaded(), Ordering::Relaxed);
	}
}

/// Recognise a command and report it. Its window, if it came to words.
fn recognise_command(
	job: Job,
	transcriber: &mut dyn Transcriber,
	report: &Report,
) -> Option<((String, u64), Vec<f32>)> {
	let started = Instant::now();
	let outcome = match &job.language {
		Some(language) => transcriber.transcribe_in(&job.samples, Some(language)),
		None => transcriber.transcribe(&job.samples),
	};
	let done = Instant::now();
	let Job { guild_id, user_id, keyword, samples, speech_ended, .. } = job;
	match outcome {
		Ok(transcript) if transcript.text.trim().is_empty() => {
			report(Notice::Unintelligible { guild_id, user_id, keyword });
			None
		}
		Ok(transcript) => {
			report(Notice::Utterance {
				guild_id: guild_id.clone(),
				user_id,
				keyword,
				text: transcript.text.trim().to_owned(),
				lang: transcript.lang,
				latency_ms: millis(done.duration_since(speech_ended)),
				recognition_ms: millis(done.duration_since(started)),
				audio_ms: milliseconds(samples.len()),
			});
			Some(((guild_id, user_id), samples))
		}
		Err(error) => {
			report(Notice::Failed { guild_id: guild_id.clone(), message: error.to_string() });
			report(Notice::Unintelligible { guild_id, user_id, keyword });
			None
		}
	}
}

fn millis(duration: Duration) -> u32 {
	u32::try_from(duration.as_millis()).unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
	use super::super::gate::fakes::*;
	use super::super::{FRAME_SAMPLES, ModelError, Spotter, Transcript, Vad};
	use super::*;
	use amhra_voice::receive::VoiceFrame;
	use std::sync::Mutex;

	struct FakeModels;

	impl Models for FakeModels {
		fn spotter(&self) -> Result<Box<dyn Spotter>, ModelError> {
			Ok(Box::new(FakeSpotter { lag: 0 }))
		}

		fn vad(&self) -> Result<Box<dyn Vad>, ModelError> {
			Ok(Box::new(FakeVad))
		}
	}

	struct FakeTranscriber;

	impl Transcriber for FakeTranscriber {
		fn transcribe(&mut self, samples: &[f32]) -> Result<Transcript, ModelError> {
			Ok(Transcript { text: format!(" {} samples ", samples.len()), lang: Some("en".to_owned()) })
		}

		fn transcribe_in(&mut self, samples: &[f32], language: Option<&str>) -> Result<Transcript, ModelError> {
			if language.is_none() {
				return self.transcribe(samples);
			}
			Ok(Transcript { text: format!("{} samples again", samples.len()), lang: language.map(str::to_owned) })
		}
	}

	fn voice(user_id: u64, frame: &[f32]) -> Heard {
		Heard::Voice(VoiceFrame {
			user_id,
			ssrc: 1,
			sequence: 0,
			pcm: frame.iter().map(|&sample| (sample * 32768.0) as i16).collect(),
			concealed: false,
		})
	}

	#[test]
	fn a_command_flows_from_the_sink_to_a_reported_utterance() {
		let notices = Arc::new(Mutex::new(Vec::new()));
		let sink_notices = Arc::clone(&notices);
		let engine = Engine::start(
			Arc::new(FakeModels),
			Box::new(FakeTranscriber),
			GateConfig::default(),
			Arc::new(move |notice| sink_notices.lock().unwrap().push(notice)),
		)
		.unwrap();
		let mut sink = engine.listen("7").unwrap();

		sink(voice(42, &keyword_frame()));
		for _ in 0..10 {
			sink(voice(42, &[LOUD; FRAME_SAMPLES]));
		}
		// Nothing more is sent: the gate thread fills the silence itself.
		let deadline = Instant::now() + Duration::from_secs(5);
		let utterance = loop {
			let found = notices
				.lock()
				.unwrap()
				.iter()
				.find(|notice| matches!(notice, Notice::Utterance { .. }))
				.cloned();
			if let Some(found) = found {
				break found;
			}
			assert!(Instant::now() < deadline, "no utterance: {:?}", notices.lock().unwrap());
			std::thread::sleep(Duration::from_millis(20));
		};
		let Notice::Utterance { guild_id, user_id, keyword, text, lang, latency_ms, .. } = utterance else {
			unreachable!()
		};
		assert_eq!((guild_id.as_str(), user_id, keyword.as_str()), ("7", 42, "AMHRA"));
		assert_eq!(lang.as_deref(), Some("en"));
		assert!(text.ends_with("samples"), "trimmed: {text:?}");
		// Half a second of silence had to pass before the command was over.
		assert!(latency_ms >= 450, "{latency_ms}");
		assert!(matches!(notices.lock().unwrap()[0], Notice::Woke { .. }));
	}

	#[test]
	fn the_recogniser_loads_on_joining_and_again_on_the_wake_word() {
		use super::super::lazy::LazyTranscriber;
		use std::sync::atomic::AtomicU32;

		let notices = Arc::new(Mutex::new(Vec::new()));
		let sink_notices = Arc::clone(&notices);
		let count = Arc::new(AtomicU32::default());
		let load_count = Arc::clone(&count);
		// How many loads there had been when each command was captured.
		let at_capture = Arc::new(Mutex::new(Vec::new()));
		let (capture_count, captures) = (Arc::clone(&count), Arc::clone(&at_capture));
		// Longer than from the wake word to the end of the command.
		let idle = Duration::from_millis(1500);
		let lazy = LazyTranscriber::new(
			"fake",
			Box::new(move || {
				load_count.fetch_add(1, Ordering::Relaxed);
				Ok(Box::new(FakeTranscriber) as Box<dyn Transcriber>)
			}),
			Some(idle),
		);
		let engine = Engine::start(
			Arc::new(FakeModels),
			Box::new(lazy),
			GateConfig::default(),
			Arc::new(move |notice| {
				if matches!(notice, Notice::Captured { .. }) {
					captures.lock().unwrap().push(capture_count.load(Ordering::Relaxed));
				}
				sink_notices.lock().unwrap().push(notice);
			}),
		)
		.unwrap();
		let ready = |want: bool| {
			let deadline = Instant::now() + Duration::from_secs(5);
			while engine.queue.ready.load(Ordering::Relaxed) != want {
				assert!(Instant::now() < deadline, "never {}", if want { "loaded" } else { "let go" });
				std::thread::sleep(Duration::from_millis(10));
			}
		};
		// Nothing loaded until a guild listens.
		std::thread::sleep(Duration::from_millis(50));
		assert_eq!(count.load(Ordering::Relaxed), 0);
		let mut sink = engine.listen("7").unwrap();
		ready(true);
		assert_eq!(count.load(Ordering::Relaxed), 1);

		// Let go once idle, and loaded again by the wake word, while the
		// command is still being said: before it was captured.
		ready(false);
		sink(voice(42, &keyword_frame()));
		for _ in 0..10 {
			sink(voice(42, &[LOUD; FRAME_SAMPLES]));
		}
		wait_for(&notices, |notice| matches!(notice, Notice::Utterance { .. }));
		assert_eq!(*at_capture.lock().unwrap(), [2]);
		assert_eq!(count.load(Ordering::Relaxed), 2);
	}

	fn wait_for(notices: &Mutex<Vec<Notice>>, found: impl Fn(&Notice) -> bool) {
		let deadline = Instant::now() + Duration::from_secs(5);
		while !notices.lock().unwrap().iter().any(&found) {
			assert!(Instant::now() < deadline, "not reported: {:?}", notices.lock().unwrap());
			std::thread::sleep(Duration::from_millis(20));
		}
	}

	#[test]
	fn a_follow_up_takes_down_an_answer_without_the_name() {
		let notices = Arc::new(Mutex::new(Vec::new()));
		let sink_notices = Arc::clone(&notices);
		let engine = Engine::start(
			Arc::new(FakeModels),
			Box::new(FakeTranscriber),
			GateConfig::default(),
			Arc::new(move |notice| sink_notices.lock().unwrap().push(notice)),
		)
		.unwrap();
		let mut sink = engine.listen("7").unwrap();
		engine.follow_up("7", 42);
		wait_for(&notices, |notice| matches!(notice, Notice::Woke { keyword, .. } if keyword == FOLLOW_UP));
		for _ in 0..10 {
			sink(voice(42, &[LOUD; FRAME_SAMPLES]));
		}
		wait_for(&notices, |notice| matches!(notice, Notice::Captured { user_id: 42, .. }));
		wait_for(&notices, |notice| matches!(notice, Notice::Utterance { keyword, .. } if keyword == FOLLOW_UP));
		// A guild nobody is listening in is not an error.
		engine.follow_up("8", 42);
	}

	fn engine() -> (Engine, Arc<Mutex<Vec<Notice>>>) {
		let notices = Arc::new(Mutex::new(Vec::new()));
		let sink_notices = Arc::clone(&notices);
		let engine = Engine::start(
			Arc::new(FakeModels),
			Box::new(FakeTranscriber),
			GateConfig::default(),
			Arc::new(move |notice| sink_notices.lock().unwrap().push(notice)),
		)
		.unwrap();
		(engine, notices)
	}

	fn retranscribed(notices: &Mutex<Vec<Notice>>) -> Vec<(Option<String>, Option<String>)> {
		notices
			.lock()
			.unwrap()
			.iter()
			.filter_map(|notice| match notice {
				Notice::Retranscribed { text, lang, .. } => Some((text.clone(), lang.clone())),
				_ => None,
			})
			.collect()
	}

	#[test]
	fn a_command_is_heard_again_until_the_bot_has_read_it() {
		let (engine, notices) = engine();
		let mut sink = engine.listen("7").unwrap();
		sink(voice(42, &keyword_frame()));
		for _ in 0..10 {
			sink(voice(42, &[LOUD; FRAME_SAMPLES]));
		}
		wait_for(&notices, |notice| matches!(notice, Notice::Utterance { .. }));

		engine.retranscribe("7", 42, Some("ja".to_owned()));
		wait_for(&notices, |notice| matches!(notice, Notice::Retranscribed { .. }));
		let heard = retranscribed(&notices);
		assert!(heard[0].0.as_deref().is_some_and(|text| text.ends_with("samples again")), "{heard:?}");
		assert_eq!(heard[0].1.as_deref(), Some("ja"));

		// Someone else's voice is not theirs to hear again.
		engine.retranscribe("7", 43, None);
		// Read: nothing is kept of it.
		engine.understood("7", 42, true);
		engine.retranscribe("7", 42, None);
		let deadline = Instant::now() + Duration::from_secs(5);
		while retranscribed(&notices).len() < 3 {
			assert!(Instant::now() < deadline);
			std::thread::sleep(Duration::from_millis(20));
		}
		let heard = retranscribed(&notices);
		assert_eq!(&heard[1..], [(None, None), (None, None)]);
	}

	#[test]
	fn a_member_is_heard_in_the_language_they_chose() {
		let (engine, notices) = engine();
		let mut sink = engine.listen("7").unwrap();
		engine.set_language(42, Some("yue".to_owned()));
		sink(voice(42, &keyword_frame()));
		for _ in 0..10 {
			sink(voice(42, &[LOUD; FRAME_SAMPLES]));
		}
		wait_for(&notices, |notice| matches!(notice, Notice::Utterance { lang: Some(lang), .. } if lang == "yue"));
	}

	#[test]
	fn what_is_being_said_is_only_taken_down_when_asked_for() {
		let (engine, notices) = engine();
		let mut sink = engine.listen("7").unwrap();
		let say = |sink: &mut crate::listen::VoiceSink, user_id| {
			sink(voice(user_id, &keyword_frame()));
			for _ in 0..80 {
				sink(voice(user_id, &[LOUD; FRAME_SAMPLES]));
				std::thread::sleep(Duration::from_millis(2));
			}
		};
		say(&mut sink, 42);
		wait_for(&notices, |notice| matches!(notice, Notice::Utterance { user_id: 42, .. }));
		assert!(!notices.lock().unwrap().iter().any(|notice| matches!(notice, Notice::Partial { .. })));

		sink(voice(43, &keyword_frame()));
		wait_for(&notices, |notice| matches!(notice, Notice::Woke { user_id: 43, .. }));
		engine.stream_transcript("7", 43);
		std::thread::sleep(Duration::from_millis(100));
		for _ in 0..80 {
			sink(voice(43, &[LOUD; FRAME_SAMPLES]));
			std::thread::sleep(Duration::from_millis(2));
		}
		wait_for(&notices, |notice| matches!(notice, Notice::Partial { user_id: 43, .. }));
		wait_for(&notices, |notice| matches!(notice, Notice::Utterance { user_id: 43, .. }));
		let notices = notices.lock().unwrap();
		let at = |found: fn(&Notice) -> bool| notices.iter().position(found).unwrap();
		assert!(
			at(|notice| matches!(notice, Notice::Partial { .. }))
				< at(|notice| matches!(notice, Notice::Utterance { user_id: 43, .. }))
		);
	}

	#[test]
	fn new_timings_reach_a_guild_already_listening() {
		let notices = Arc::new(Mutex::new(Vec::new()));
		let sink_notices = Arc::clone(&notices);
		let engine = Engine::start(
			Arc::new(FakeModels),
			Box::new(FakeTranscriber),
			GateConfig::default(),
			Arc::new(move |notice| sink_notices.lock().unwrap().push(notice)),
		)
		.unwrap();
		let mut sink = engine.listen("7").unwrap();
		let patient = GateConfig { end_silence_ms: 1500, ..engine.config() };
		engine.set_config(patient);
		assert_eq!(engine.config(), patient);

		sink(voice(42, &keyword_frame()));
		for _ in 0..10 {
			sink(voice(42, &[LOUD; FRAME_SAMPLES]));
		}
		wait_for(&notices, |notice| matches!(notice, Notice::Utterance { .. }));
		let latency = notices.lock().unwrap().iter().find_map(|notice| match notice {
			Notice::Utterance { latency_ms, .. } => Some(*latency_ms),
			_ => None,
		});
		// The command waited out the new silence, not the half second it
		// started with.
		assert!(latency.unwrap() >= 1450, "{latency:?}");
	}

	#[test]
	fn a_full_queue_drops_instead_of_blocking_the_receive_thread() {
		struct Stuck;
		impl Models for Stuck {
			fn spotter(&self) -> Result<Box<dyn Spotter>, ModelError> {
				// Holds the gate thread up on its first frame.
				std::thread::sleep(Duration::from_secs(1));
				Ok(Box::new(FakeSpotter { lag: 0 }))
			}
			fn vad(&self) -> Result<Box<dyn Vad>, ModelError> {
				Ok(Box::new(FakeVad))
			}
		}
		let engine =
			Engine::start(Arc::new(Stuck), Box::new(FakeTranscriber), GateConfig::default(), Arc::new(|_| {}))
				.unwrap();
		let mut sink = engine.listen("7").unwrap();
		let started = Instant::now();
		for _ in 0..FRAME_QUEUE * 3 {
			sink(voice(42, &[0.0; FRAME_SAMPLES]));
		}
		assert!(started.elapsed() < Duration::from_millis(500), "the sink never waits");
	}
}
