//! `amhra-fleet` — the process that runs amhra's helper bots.
//!
//! The main bot plays in one voice channel per server. Helpers are extra bot
//! accounts that play in the others, in parallel. This process logs every
//! helper in to Discord's gateway, picks a free one when the bot asks for a
//! channel, seats it there, and gives each helper its own `amhra-sidecar`
//! for the voice connection and the audio, so a helper plays exactly the way
//! the main bot does. The bot keeps the queues and every message; it drives a
//! helper's playback with the sidecar's own commands, through this process.
//!
//! ```text
//! bot (TypeScript) ──stdin/stdout──▶ amhra-fleet ──gateway──▶ Discord (one login per helper)
//!                                         │
//!                                         ├──▶ amhra-sidecar (helper 1)
//!                                         └──▶ amhra-sidecar (helper 2)
//! ```
//!
//! Usage: `amhra-fleet --sidecar <path> [-- <sidecar args>...]`. The sidecar
//! args (the cache directory, the client ladder) are passed to every helper's
//! sidecar. Frames on stdin and stdout are length-prefixed JSON, as with the
//! sidecar (see `protocol.rs`); logs go to stderr. Losing stdin means the bot
//! is gone: every helper leaves and the process exits.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc as std_mpsc;
use std::time::{Duration, Instant};

use amhra_fleet::fleet::{Effect, Fleet};
use amhra_fleet::gateway::{self, GatewayEvent, GatewayHandle};
use amhra_fleet::protocol::{FLEET_PROTOCOL_VERSION, FleetCommand, FleetEvent};
use amhra_sidecar::framing::{read_frame, write_frame};
use amhra_sidecar::protocol::{Command as VoiceCommand, Event as VoiceEvent};
use tokio::sync::mpsc;

/// How often joins are checked for a timeout.
const TICK: Duration = Duration::from_millis(250);
/// How long a sidecar told to stop gets before it is killed.
const STOP_GRACE: Duration = Duration::from_secs(5);
/// The same at shutdown: short enough that, after the 0.5 s for the leaves,
/// a hung sidecar is killed before the bot's own 5 s kill of the fleet would
/// leave it orphaned.
const SHUTDOWN_STOP_GRACE: Duration = Duration::from_secs(3);

/// Everything the main loop reacts to. Gateway and sidecar inputs carry the
/// generation they were started under, so one replaced a moment ago cannot
/// speak for its successor.
enum Input {
	Command(FleetCommand),
	StdinClosed,
	Gateway { bot: String, generation: u64, event: GatewayEvent },
	Sidecar { bot: String, generation: u64, event: VoiceEvent },
	SidecarExited { bot: String, generation: u64 },
}

struct Args {
	sidecar: String,
	sidecar_args: Vec<String>,
}

fn parse_args() -> Result<Args, String> {
	let mut args = std::env::args().skip(1);
	let mut sidecar = None;
	let mut sidecar_args = Vec::new();
	while let Some(arg) = args.next() {
		match arg.as_str() {
			"--sidecar" => sidecar = args.next(),
			"--" => {
				sidecar_args.extend(args.by_ref());
			}
			other => return Err(format!("unknown argument {other}")),
		}
	}
	Ok(Args { sidecar: sidecar.ok_or("--sidecar <path> is required")?, sidecar_args })
}

/// A helper's running sidecar.
struct SidecarProcess {
	generation: u64,
	commands: std_mpsc::Sender<VoiceCommand>,
	child: Child,
}

struct Runtime {
	args: Args,
	fleet: Fleet,
	inputs: mpsc::UnboundedSender<Input>,
	events: std_mpsc::Sender<FleetEvent>,
	gateways: HashMap<String, (u64, GatewayHandle)>,
	sidecars: HashMap<String, SidecarProcess>,
	/// Threads seeing stopped sidecars out (or killing them), which shutdown
	/// waits for so none is left orphaned.
	stopping: Vec<std::thread::JoinHandle<()>>,
	/// Shutting down: stopped sidecars get SHUTDOWN_STOP_GRACE.
	shutting_down: bool,
	generation: u64,
}

impl Runtime {
	fn next_generation(&mut self) -> u64 {
		self.generation += 1;
		self.generation
	}

	fn emit(&self, event: FleetEvent) {
		let _ = self.events.send(event);
	}

	fn apply(&mut self, effects: Vec<Effect>) {
		for effect in effects {
			match effect {
				Effect::Emit(event) => self.emit(event),
				Effect::Login { bot, token, presence } => {
					if let Some((_, old)) = self.gateways.remove(&bot) {
						old.close();
					}
					let generation = self.next_generation();
					let (tx, mut rx) = mpsc::unbounded_channel::<((String, u64), GatewayEvent)>();
					let handle = gateway::connect(token, presence, (bot.clone(), generation), tx);
					let inputs = self.inputs.clone();
					tokio::spawn(async move {
						while let Some(((bot, generation), event)) = rx.recv().await {
							if inputs.send(Input::Gateway { bot, generation, event }).is_err() {
								return;
							}
						}
					});
					eprintln!("[{bot}] logging in");
					self.gateways.insert(bot, (generation, handle));
				}
				Effect::Presence { bot, presence } => {
					if let Some((_, handle)) = self.gateways.get(&bot) {
						handle.presence(presence);
					}
				}
				Effect::Logout { bot } => {
					if let Some((_, handle)) = self.gateways.remove(&bot) {
						handle.close();
					}
					self.stop_sidecar(&bot);
					eprintln!("[{bot}] logged out");
				}
				Effect::VoiceState { bot, guild_id, channel_id } => {
					if let Some((_, handle)) = self.gateways.get(&bot) {
						handle.voice_state(&guild_id, channel_id.as_deref());
					}
				}
				Effect::Sidecar { bot, command } => self.send_to_sidecar(bot, command),
			}
		}
		if self.fleet.take_dirty() {
			self.emit(FleetEvent::Bots { bots: self.fleet.status() });
		}
	}

	/// Send a helper's sidecar a command. Only `connect` starts one: anything
	/// else for a helper with no sidecar has nothing to act on.
	fn send_to_sidecar(&mut self, bot: String, command: VoiceCommand) {
		if !self.sidecars.contains_key(&bot) {
			if !matches!(command, VoiceCommand::Connect { .. }) {
				return;
			}
			if let Err(error) = self.start_sidecar(&bot) {
				eprintln!("[{bot}] sidecar would not start: {error}");
				self.emit(FleetEvent::Error { bot_id: Some(bot.clone()), message: format!("sidecar would not start: {error}") });
				let effects = self.fleet.on_sidecar_exited(&bot);
				self.apply(effects);
				return;
			}
		}
		if let Some(process) = self.sidecars.get(&bot) {
			let _ = process.commands.send(command);
		}
	}

	fn start_sidecar(&mut self, bot: &str) -> std::io::Result<()> {
		let generation = self.next_generation();
		let mut child = Command::new(&self.args.sidecar)
			.args(&self.args.sidecar_args)
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.stderr(Stdio::piped())
			.spawn()?;
		let stdin = child.stdin.take().expect("piped");
		let stdout = child.stdout.take().expect("piped");
		let stderr = child.stderr.take().expect("piped");

		let (commands, rx) = std_mpsc::channel::<VoiceCommand>();
		std::thread::spawn(move || write_commands(stdin, rx));

		let inputs = self.inputs.clone();
		let name = bot.to_owned();
		std::thread::spawn(move || {
			let mut reader = BufReader::new(stdout);
			let mut buffer = Vec::new();
			loop {
				match read_frame::<VoiceEvent>(&mut reader, &mut buffer) {
					Ok(event) => {
						if inputs.send(Input::Sidecar { bot: name.clone(), generation, event }).is_err() {
							return;
						}
					}
					Err(error) if error.is_eof() => break,
					Err(error) => {
						eprintln!("[{name}] unreadable sidecar frame: {error}");
						break;
					}
				}
			}
			let _ = inputs.send(Input::SidecarExited { bot: name, generation });
		});

		let name = bot.to_owned();
		std::thread::spawn(move || {
			for line in BufReader::new(stderr).lines().map_while(Result::ok) {
				eprintln!("[{name}] sidecar: {line}");
			}
		});

		eprintln!("[{bot}] sidecar started (pid {})", child.id());
		self.sidecars.insert(bot.to_owned(), SidecarProcess { generation, commands, child });
		Ok(())
	}

	fn stop_sidecar(&mut self, bot: &str) {
		let Some(mut process) = self.sidecars.remove(bot) else { return };
		let _ = process.commands.send(VoiceCommand::Shutdown);
		// Dropping the sender ends the writer thread, which closes stdin: the
		// sidecar's own signal to exit.
		drop(process.commands);
		self.stopping.retain(|handle| !handle.is_finished());
		let grace = if self.shutting_down { SHUTDOWN_STOP_GRACE } else { STOP_GRACE };
		self.stopping.push(std::thread::spawn(move || {
			let deadline = Instant::now() + grace;
			while Instant::now() < deadline {
				if let Ok(Some(_)) = process.child.try_wait() {
					return;
				}
				std::thread::sleep(Duration::from_millis(100));
			}
			let _ = process.child.kill();
			let _ = process.child.wait();
		}));
	}

	/// Returns false when the process should exit.
	fn handle(&mut self, input: Input) -> bool {
		match input {
			Input::Command(command) => match command {
				FleetCommand::SetBots { bots } => {
					let effects = self.fleet.set_bots(bots);
					self.apply(effects);
				}
				FleetCommand::Join { request_id, guild_id, channel_id } => {
					let effects = self.fleet.join(request_id, guild_id, channel_id, Instant::now());
					self.apply(effects);
				}
				FleetCommand::Leave { bot_id, guild_id } => {
					let effects = self.fleet.leave(&bot_id, &guild_id);
					self.apply(effects);
				}
				FleetCommand::Voice { bot_id, command } => {
					let effects = self.fleet.voice(&bot_id, command);
					self.apply(effects);
				}
				FleetCommand::ListBots => self.emit(FleetEvent::Bots { bots: self.fleet.status() }),
				FleetCommand::Shutdown => return false,
			},
			Input::StdinClosed => return false,
			Input::Gateway { bot, generation, event } => {
				if self.gateways.get(&bot).is_none_or(|(current, _)| *current != generation) {
					return true;
				}
				match &event {
					GatewayEvent::Ready { user } => eprintln!("[{bot}] logged in as {}", user.username),
					GatewayEvent::Failed { reason } => eprintln!("[{bot}] login refused: {reason}"),
					GatewayEvent::Reconnecting { reason } => eprintln!("[{bot}] reconnecting: {reason}"),
					_ => {}
				}
				let effects = self.fleet.on_gateway(&bot, event, Instant::now());
				self.apply(effects);
			}
			Input::Sidecar { bot, generation, event } => {
				if self.sidecars.get(&bot).is_none_or(|process| process.generation != generation) {
					return true;
				}
				let effects = self.fleet.on_sidecar(&bot, event, Instant::now());
				self.apply(effects);
			}
			Input::SidecarExited { bot, generation } => {
				if self.sidecars.get(&bot).is_none_or(|process| process.generation != generation) {
					return true;
				}
				eprintln!("[{bot}] sidecar exited");
				if let Some(mut process) = self.sidecars.remove(&bot) {
					let _ = process.child.wait();
				}
				let effects = self.fleet.on_sidecar_exited(&bot);
				self.apply(effects);
			}
		}
		true
	}
}

fn write_commands(mut stdin: ChildStdin, rx: std_mpsc::Receiver<VoiceCommand>) {
	for command in rx {
		if write_frame(&mut stdin, &command).is_err() || stdin.flush().is_err() {
			return;
		}
	}
}

fn main() {
	let args = match parse_args() {
		Ok(args) => args,
		Err(error) => {
			eprintln!("amhra-fleet: {error}");
			std::process::exit(2);
		}
	};
	let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio runtime");
	runtime.block_on(run(args));
}

async fn run(args: Args) {
	let (inputs, mut rx) = mpsc::unbounded_channel::<Input>();

	// Events go out on their own thread, so a slow reader never holds up a
	// heartbeat.
	let (events, event_rx) = std_mpsc::channel::<FleetEvent>();
	let writer = std::thread::spawn(move || {
		let mut stdout = std::io::stdout().lock();
		for event in event_rx {
			if write_frame(&mut stdout, &event).is_err() || stdout.flush().is_err() {
				return;
			}
		}
	});

	let stdin_inputs = inputs.clone();
	std::thread::spawn(move || {
		let mut stdin = std::io::stdin().lock();
		let mut buffer = Vec::new();
		loop {
			match read_frame::<FleetCommand>(&mut stdin, &mut buffer) {
				Ok(command) => {
					if stdin_inputs.send(Input::Command(command)).is_err() {
						return;
					}
				}
				Err(error) if error.is_eof() => break,
				// One bad frame is a bug on the other side, not a reason to
				// drop every helper's music. A desynchronised stream, though,
				// cannot be read further.
				Err(amhra_sidecar::framing::FrameError::Json(error)) => {
					eprintln!("amhra-fleet: unreadable command: {error}");
				}
				Err(error) => {
					eprintln!("amhra-fleet: stdin: {error}");
					break;
				}
			}
		}
		let _ = stdin_inputs.send(Input::StdinClosed);
	});

	let mut state = Runtime {
		args,
		fleet: Fleet::new(),
		inputs,
		events,
		gateways: HashMap::new(),
		sidecars: HashMap::new(),
		stopping: Vec::new(),
		shutting_down: false,
		generation: 0,
	};
	state.emit(FleetEvent::Hello { version: FLEET_PROTOCOL_VERSION, pid: std::process::id() });

	let mut tick = tokio::time::interval(TICK);
	tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
	loop {
		tokio::select! {
			input = rx.recv() => {
				let Some(input) = input else { break };
				if !state.handle(input) {
					break;
				}
			}
			_ = tick.tick() => {
				let effects = state.fleet.tick(Instant::now());
				state.apply(effects);
			}
		}
	}

	eprintln!("amhra-fleet: shutting down");
	state.shutting_down = true;
	let effects = state.fleet.shutdown();
	state.apply(effects);
	// Give the leaves a moment to reach Discord before the sockets close.
	tokio::time::sleep(Duration::from_millis(500)).await;
	for (_, (_, handle)) in state.gateways.drain() {
		handle.close();
	}
	let bots: Vec<String> = state.sidecars.keys().cloned().collect();
	for bot in bots {
		state.stop_sidecar(&bot);
	}
	// Each stop thread ends within SHUTDOWN_STOP_GRACE, killing a sidecar that hangs.
	let stopping = std::mem::take(&mut state.stopping);
	let _ = tokio::task::spawn_blocking(move || {
		for handle in stopping {
			let _ = handle.join();
		}
	})
	.await;
	drop(state);
	let _ = writer.join();
}
