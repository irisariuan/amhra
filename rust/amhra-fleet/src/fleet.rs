//! The fleet's bookkeeping: which helpers are logged in, where each is
//! sitting, and which one is free to send to a channel.
//!
//! No I/O happens here. Every input — a command from the bot, a gateway event,
//! a sidecar event, the clock — returns the [`Effect`]s it calls for, and
//! `main.rs` carries them out. That keeps the join and leave rules testable
//! without Discord.
//!
//! A helper takes one channel per server (Discord gives a user one voice state
//! per server), so "free" is per server: a helper playing in one server is
//! still free in every other.
//!
//! The one rule that is not Discord's: a helper someone moves to another
//! channel stops and leaves, rather than following the way the main bot does.
//! Which bot plays where is decided when music is asked for; a helper dragged
//! into a channel it was not asked to would be playing somebody else's queue.

use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

use amhra_sidecar::protocol::{Command as VoiceCommand, Event as VoiceEvent};

use crate::gateway::{BotUser, GatewayEvent};
use crate::protocol::{
	BotConfig, BotState, BotStatus, FleetEvent, JoinFailure, LeaveReason, Presence, SeatStatus,
};

/// How long Discord gets to answer a join with both halves of the voice
/// handshake.
pub const JOIN_TIMEOUT: Duration = Duration::from_secs(15);
/// How long to wait for an old voice state to clear before joining anyway.
pub const CLEAR_TIMEOUT: Duration = Duration::from_secs(1);
/// How long a seat whose voice connection dropped waits for the gateway's
/// voice state, which says whether the helper was moved or removed.
pub const MOVE_GRACE: Duration = Duration::from_secs(2);
/// The sidecar's reason when the bot itself said `disconnect`.
const ASKED_TO_LEAVE: &str = "asked to leave";
/// Most commands held for a helper still joining. A join is seconds long and a
/// user action is a handful of commands, so this is slack, not a queue.
const MAX_PENDING: usize = 64;

/// Something for `main.rs` to do.
#[derive(Debug, Clone)]
pub enum Effect {
	/// Start (or restart) a helper's gateway with this token, showing this
	/// presence from the start.
	Login { bot: String, token: String, presence: Option<Presence> },
	/// Op 3 on a helper's gateway: a new status or activity, live.
	Presence { bot: String, presence: Option<Presence> },
	/// Close a helper's gateway and stop its sidecar.
	Logout { bot: String },
	/// Op 4 on a helper's gateway. Deafened where its sidecar does not
	/// listen, so Discord sends it nobody's audio there.
	VoiceState { bot: String, guild_id: String, channel_id: Option<String>, deaf: bool },
	/// A command for a helper's sidecar, starting it first if need be.
	Sidecar { bot: String, command: VoiceCommand },
	Emit(FleetEvent),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
	/// An old voice state is being stood down before the join.
	Clearing,
	/// Op 4 sent; waiting for the voice state and server.
	Joining,
	/// The sidecar has the credentials.
	Connected,
}

#[derive(Debug)]
struct Seat {
	channel_id: String,
	request_id: String,
	phase: Phase,
	deadline: Option<Instant>,
	session_id: Option<String>,
	token: Option<String>,
	endpoint: Option<String>,
	/// The sidecar said audio can flow.
	ready: bool,
	/// Playback commands that arrived before the sidecar heard of the server.
	pending: Vec<VoiceCommand>,
	/// Voice commands are on in this server: the helper's sidecar listens
	/// for the wake word. Kept from `Join` and every `SetListen`, so a
	/// reconnect hands the sidecar the latest.
	listen: bool,
}

#[derive(Debug)]
struct Bot {
	id: String,
	token: String,
	presence: Option<Presence>,
	state: BotState,
	error: Option<String>,
	user: Option<BotUser>,
	guilds: BTreeSet<String>,
	/// Servers in an outage: still listed, but nobody is sent there.
	unavailable: BTreeSet<String>,
	seats: BTreeMap<String, Seat>,
	/// Channels the helper sits in without a seat: left over from before a
	/// restart, or dragged in by someone. Stood down as soon as they are seen.
	strays: BTreeMap<String, String>,
}

impl Bot {
	fn new(config: &BotConfig) -> Self {
		Self {
			id: config.id.clone(),
			token: config.token.clone(),
			presence: config.presence.clone(),
			state: BotState::Connecting,
			error: None,
			user: None,
			guilds: BTreeSet::new(),
			unavailable: BTreeSet::new(),
			seats: BTreeMap::new(),
			strays: BTreeMap::new(),
		}
	}

	fn free_in(&self, guild_id: &str) -> bool {
		self.state == BotState::Online
			&& self.user.is_some()
			&& self.guilds.contains(guild_id)
			&& !self.unavailable.contains(guild_id)
			&& !self.seats.contains_key(guild_id)
	}

	fn status(&self) -> BotStatus {
		BotStatus {
			id: self.id.clone(),
			state: self.state,
			error: self.error.clone(),
			user_id: self.user.as_ref().map(|user| user.id.clone()),
			username: self.user.as_ref().map(|user| user.username.clone()),
			avatar: self.user.as_ref().and_then(|user| user.avatar.clone()),
			guild_ids: self.guilds.iter().cloned().collect(),
			// Seats still joining are listed too (not ready), so the bot does
			// not count the helper as free in that server.
			seats: self
				.seats
				.iter()
				.map(|(guild_id, seat)| SeatStatus {
					guild_id: guild_id.clone(),
					channel_id: seat.channel_id.clone(),
					ready: seat.phase == Phase::Connected && seat.ready,
				})
				.collect(),
		}
	}
}

/// Every helper, in the order the bot prefers them.
#[derive(Debug, Default)]
pub struct Fleet {
	bots: Vec<Bot>,
	/// Something the `Bots` event shows has changed since it was last sent.
	dirty: bool,
}

impl Fleet {
	pub fn new() -> Self {
		Self::default()
	}

	fn bot_mut(&mut self, id: &str) -> Option<&mut Bot> {
		self.bots.iter_mut().find(|bot| bot.id == id)
	}

	/// What `Bots` would say now.
	pub fn status(&self) -> Vec<BotStatus> {
		self.bots.iter().map(Bot::status).collect()
	}

	/// Whether `Bots` is due, clearing the flag.
	pub fn take_dirty(&mut self) -> bool {
		std::mem::take(&mut self.dirty)
	}

	/// Replace the helper list.
	pub fn set_bots(&mut self, configs: Vec<BotConfig>) -> Vec<Effect> {
		let mut effects = Vec::new();
		let mut old = std::mem::take(&mut self.bots);
		let mut seen = BTreeSet::new();
		for config in configs {
			// The same id twice would be one login answering for two rows.
			if !seen.insert(config.id.clone()) {
				continue;
			}
			match old.iter().position(|bot| bot.id == config.id) {
				Some(index) if old[index].token == config.token => {
					let mut bot = old.remove(index);
					if bot.presence != config.presence {
						bot.presence = config.presence.clone();
						effects.push(Effect::Presence { bot: bot.id.clone(), presence: config.presence.clone() });
					}
					self.bots.push(bot);
				}
				found => {
					if let Some(index) = found {
						let mut previous = old.remove(index);
						end_all(&mut previous, LeaveReason::BotGone, &mut effects);
						effects.push(Effect::Logout { bot: previous.id });
					}
					effects.push(Effect::Login {
						bot: config.id.clone(),
						token: config.token.clone(),
						presence: config.presence.clone(),
					});
					self.bots.push(Bot::new(&config));
				}
			}
		}
		for mut gone in old {
			end_all(&mut gone, LeaveReason::BotGone, &mut effects);
			effects.push(Effect::Logout { bot: gone.id });
		}
		self.dirty = true;
		effects
	}

	/// Seat the first free helper in `channel_id`.
	pub fn join(&mut self, request_id: String, guild_id: String, channel_id: String, listen: bool, now: Instant) -> Vec<Effect> {
		let Some(bot) = self.bots.iter_mut().find(|bot| bot.free_in(&guild_id)) else {
			return vec![Effect::Emit(FleetEvent::JoinFailed { request_id, guild_id, reason: JoinFailure::NoFreeBot })];
		};
		let mut effects = Vec::new();
		// Discord only hands out a voice token for a new voice session, so a
		// helper still sitting somewhere in the server leaves first.
		let clearing = bot.strays.remove(&guild_id).is_some();
		let (phase, deadline, target) = if clearing {
			(Phase::Clearing, now + CLEAR_TIMEOUT, None)
		} else {
			(Phase::Joining, now + JOIN_TIMEOUT, Some(channel_id.clone()))
		};
		effects.push(Effect::VoiceState { bot: bot.id.clone(), guild_id: guild_id.clone(), channel_id: target, deaf: !listen });
		bot.seats.insert(
			guild_id,
			Seat {
				channel_id,
				request_id,
				phase,
				deadline: Some(deadline),
				session_id: None,
				token: None,
				endpoint: None,
				ready: false,
				pending: Vec::new(),
				listen,
			},
		);
		self.dirty = true;
		effects
	}

	/// The bot is done with a helper in a server.
	pub fn leave(&mut self, bot_id: &str, guild_id: &str) -> Vec<Effect> {
		let mut effects = Vec::new();
		match self.bot_mut(bot_id) {
			Some(bot) if bot.seats.contains_key(guild_id) => {
				end_seat(bot, guild_id, LeaveReason::Asked, true, &mut effects);
				self.dirty = true;
			}
			// Nothing seated: still answer, so the bot's side settles, and
			// still stand down anything left in the channel.
			_ => {
				if self.bot_mut(bot_id).is_some() {
					effects.push(Effect::VoiceState { bot: bot_id.to_owned(), guild_id: guild_id.to_owned(), channel_id: None, deaf: false });
				}
				effects.push(Effect::Emit(FleetEvent::Left {
					bot_id: bot_id.to_owned(),
					guild_id: guild_id.to_owned(),
					reason: LeaveReason::Asked,
				}));
			}
		}
		effects
	}

	/// A playback command from the bot for one helper.
	pub fn voice(&mut self, bot_id: &str, command: VoiceCommand) -> Vec<Effect> {
		let error = |message: String| vec![Effect::Emit(FleetEvent::Error { bot_id: Some(bot_id.to_owned()), message })];
		if matches!(command, VoiceCommand::Connect { .. } | VoiceCommand::Disconnect { .. } | VoiceCommand::Shutdown) {
			return error("connect, disconnect and shutdown belong to the fleet".into());
		}
		let Some(bot) = self.bot_mut(bot_id) else {
			return error(format!("no helper {bot_id}"));
		};
		let Some(guild_id) = command.guild_id().map(str::to_owned) else {
			return vec![Effect::Sidecar { bot: bot_id.to_owned(), command }];
		};
		let mut effects = Vec::new();
		if let (VoiceCommand::SetListen { listen, .. }, Some(seat)) = (&command, bot.seats.get_mut(&guild_id))
			&& seat.listen != *listen
		{
			seat.listen = *listen;
			// Deafened or not to match, once its op 4 has gone.
			if seat.phase != Phase::Clearing {
				effects.push(Effect::VoiceState {
					bot: bot_id.to_owned(),
					guild_id: guild_id.clone(),
					channel_id: Some(seat.channel_id.clone()),
					deaf: !*listen,
				});
			}
		}
		match bot.seats.get_mut(&guild_id) {
			Some(seat) if seat.phase == Phase::Connected => {
				effects.push(Effect::Sidecar { bot: bot_id.to_owned(), command });
				effects
			}
			Some(seat) => {
				if seat.pending.len() < MAX_PENDING {
					seat.pending.push(command);
				}
				effects
			}
			// A stop for a server the fleet has no seat in still goes through:
			// if the two sides disagree, dropping the one command that ends
			// the music is the worst choice.
			None if matches!(command, VoiceCommand::Stop { .. }) => {
				vec![Effect::Sidecar { bot: bot_id.to_owned(), command }]
			}
			None => Vec::new(),
		}
	}

	/// Leave everything, for shutdown.
	pub fn shutdown(&mut self) -> Vec<Effect> {
		let mut effects = Vec::new();
		for bot in &mut self.bots {
			end_all(bot, LeaveReason::BotGone, &mut effects);
			effects.push(Effect::Logout { bot: bot.id.clone() });
		}
		effects
	}

	pub fn on_gateway(&mut self, bot_id: &str, event: GatewayEvent, now: Instant) -> Vec<Effect> {
		let mut effects = Vec::new();
		let Some(bot) = self.bot_mut(bot_id) else { return effects };
		let mut dirty = true;
		match event {
			GatewayEvent::Ready { user } => {
				// A fresh session: Discord drops voice held by the old one, so
				// nothing seated before it is still playing. Nobody sent the
				// helper away, so it is not `Removed`.
				end_all(bot, LeaveReason::BotGone, &mut effects);
				bot.guilds.clear();
				bot.unavailable.clear();
				bot.strays.clear();
				bot.user = Some(user);
				bot.state = BotState::Online;
				bot.error = None;
			}
			GatewayEvent::Resumed => {
				bot.state = BotState::Online;
				bot.error = None;
			}
			GatewayEvent::UserUpdate { user } => {
				// A new name or avatar, set from the dashboard.
				bot.user = Some(user);
			}
			GatewayEvent::Reconnecting { reason } => {
				bot.state = BotState::Connecting;
				bot.error = Some(reason);
			}
			GatewayEvent::Failed { reason } => {
				end_all(bot, LeaveReason::BotGone, &mut effects);
				bot.state = BotState::Failed;
				bot.error = Some(reason);
			}
			GatewayEvent::GuildAvailable { guild_id, own_channel } => {
				bot.guilds.insert(guild_id.clone());
				bot.unavailable.remove(&guild_id);
				if let Some(channel) = own_channel
					&& !bot.seats.contains_key(&guild_id)
				{
					bot.strays.insert(guild_id.clone(), channel);
					effects.push(Effect::VoiceState { bot: bot.id.clone(), guild_id, channel_id: None, deaf: false });
				}
			}
			GatewayEvent::GuildUnavailable { guild_id } => {
				// Seats there are kept: the outage may pass without a word.
				bot.unavailable.insert(guild_id);
			}
			GatewayEvent::GuildGone { guild_id } => {
				bot.guilds.remove(&guild_id);
				bot.unavailable.remove(&guild_id);
				bot.strays.remove(&guild_id);
				if bot.seats.contains_key(&guild_id) {
					end_seat(bot, &guild_id, LeaveReason::Removed, false, &mut effects);
				}
			}
			GatewayEvent::VoiceState { guild_id, channel_id, session_id } => {
				dirty = voice_state(bot, guild_id, channel_id, session_id, now, &mut effects);
			}
			GatewayEvent::VoiceServer { guild_id, token, endpoint } => {
				dirty = false;
				if let Some(seat) = bot.seats.get_mut(&guild_id) {
					match seat.phase {
						Phase::Clearing => {}
						Phase::Joining => {
							seat.token = Some(token);
							seat.endpoint = endpoint;
							dirty = try_connect(bot, &guild_id, &mut effects);
						}
						Phase::Connected => {
							// The voice server changed under a seated helper.
							// The sidecar swaps the connection and plays on.
							seat.token = Some(token);
							if endpoint.is_some() {
								seat.endpoint = endpoint;
								// A socket closed for this switch is not a removal:
								// end the grace, and a later failure starts another.
								seat.deadline = None;
								connect_command(bot, &guild_id, &mut effects);
							}
						}
					}
				}
			}
		}
		self.dirty |= dirty;
		effects
	}

	pub fn on_sidecar(&mut self, bot_id: &str, event: VoiceEvent, now: Instant) -> Vec<Effect> {
		let mut effects = Vec::new();
		let Some(bot) = self.bot_mut(bot_id) else { return effects };
		match &event {
			VoiceEvent::Ready { guild_id, .. } => {
				if let Some(seat) = bot.seats.get_mut(guild_id) {
					seat.ready = true;
					self.dirty = true;
				}
			}
			VoiceEvent::Disconnected { guild_id, reason } => {
				// Its answer to our own `disconnect` says nothing new. Anything
				// else is the voice connection gone: kicked, moved (which a
				// helper does not follow), or lost for good. The voice socket
				// often closes before the gateway's voice state arrives, so the
				// seat waits briefly for it to tell moved from removed; `tick`
				// ends it as the bot's own loss if nothing comes.
				if reason == ASKED_TO_LEAVE {
					return effects;
				}
				if let Some(seat) = bot.seats.get_mut(guild_id)
					&& seat.phase == Phase::Connected
					&& seat.deadline.is_none()
				{
					seat.deadline = Some(now + MOVE_GRACE);
				}
				return effects;
			}
			_ => {}
		}
		effects.push(Effect::Emit(FleetEvent::Voice { bot_id: bot_id.to_owned(), event }));
		effects
	}

	/// A helper's sidecar exited, or would not start. Everything it played is
	/// gone with it.
	pub fn on_sidecar_exited(&mut self, bot_id: &str) -> Vec<Effect> {
		let mut effects = Vec::new();
		let Some(bot) = self.bot_mut(bot_id) else { return effects };
		let connected: Vec<String> =
			bot.seats.iter().filter(|(_, seat)| seat.phase == Phase::Connected).map(|(id, _)| id.clone()).collect();
		for guild_id in connected {
			end_seat(bot, &guild_id, LeaveReason::SidecarExited, true, &mut effects);
		}
		self.dirty = true;
		effects
	}

	/// Time out joins Discord never answered, and seats whose voice
	/// connection dropped with no voice state to explain it.
	pub fn tick(&mut self, now: Instant) -> Vec<Effect> {
		let mut effects = Vec::new();
		for bot in &mut self.bots {
			let due: Vec<(String, Phase)> = bot
				.seats
				.iter()
				.filter(|(_, seat)| seat.deadline.is_some_and(|deadline| deadline <= now))
				.map(|(id, seat)| (id.clone(), seat.phase))
				.collect();
			for (guild_id, phase) in due {
				match phase {
					Phase::Clearing => start_join(bot, &guild_id, now, &mut effects),
					Phase::Joining => end_seat(bot, &guild_id, LeaveReason::Removed, true, &mut effects),
					// A person removing it arrives as a voice state; none came.
					Phase::Connected => end_seat(bot, &guild_id, LeaveReason::BotGone, true, &mut effects),
				}
				self.dirty = true;
			}
		}
		effects
	}
}

/// A helper's own voice state changed. Returns whether the status changed.
fn voice_state(
	bot: &mut Bot,
	guild_id: String,
	channel_id: Option<String>,
	session_id: String,
	now: Instant,
	effects: &mut Vec<Effect>,
) -> bool {
	let Some(seat) = bot.seats.get_mut(&guild_id) else {
		// Sitting somewhere unasked: stand it down.
		match channel_id {
			Some(channel) => {
				bot.strays.insert(guild_id.clone(), channel);
				effects.push(Effect::VoiceState { bot: bot.id.clone(), guild_id, channel_id: None, deaf: false });
			}
			None => {
				bot.strays.remove(&guild_id);
			}
		}
		return false;
	};
	match seat.phase {
		Phase::Clearing => {
			if channel_id.is_none() {
				start_join(bot, &guild_id, now, effects);
			}
			false
		}
		Phase::Joining => {
			if channel_id.as_deref() == Some(seat.channel_id.as_str()) {
				seat.session_id = Some(session_id);
				try_connect(bot, &guild_id, effects)
			} else {
				false
			}
		}
		Phase::Connected => match channel_id {
			None => {
				end_seat(bot, &guild_id, LeaveReason::Removed, false, effects);
				true
			}
			Some(channel) if channel != seat.channel_id => {
				end_seat(bot, &guild_id, LeaveReason::Moved, true, effects);
				true
			}
			Some(_) => {
				seat.session_id = Some(session_id);
				false
			}
		},
	}
}

fn start_join(bot: &mut Bot, guild_id: &str, now: Instant, effects: &mut Vec<Effect>) {
	let Some(seat) = bot.seats.get_mut(guild_id) else { return };
	seat.phase = Phase::Joining;
	seat.deadline = Some(now + JOIN_TIMEOUT);
	effects.push(Effect::VoiceState {
		bot: bot.id.clone(),
		guild_id: guild_id.to_owned(),
		channel_id: Some(seat.channel_id.clone()),
		deaf: !seat.listen,
	});
}

/// Hand the sidecar the credentials once both halves are in. Returns whether
/// the helper is now seated.
fn try_connect(bot: &mut Bot, guild_id: &str, effects: &mut Vec<Effect>) -> bool {
	let Some(seat) = bot.seats.get_mut(guild_id) else { return false };
	if seat.session_id.is_none() || seat.token.is_none() || seat.endpoint.is_none() {
		return false;
	}
	seat.phase = Phase::Connected;
	seat.deadline = None;
	connect_command(bot, guild_id, effects);
	let Some(seat) = bot.seats.get_mut(guild_id) else { return false };
	let user_id = bot.user.as_ref().map(|user| user.id.clone()).unwrap_or_default();
	effects.push(Effect::Emit(FleetEvent::Joined {
		request_id: seat.request_id.clone(),
		bot_id: bot.id.clone(),
		user_id,
		guild_id: guild_id.to_owned(),
		channel_id: seat.channel_id.clone(),
	}));
	for command in std::mem::take(&mut seat.pending) {
		effects.push(Effect::Sidecar { bot: bot.id.clone(), command });
	}
	true
}

fn connect_command(bot: &Bot, guild_id: &str, effects: &mut Vec<Effect>) {
	let Some(seat) = bot.seats.get(guild_id) else { return };
	let (Some(session_id), Some(token), Some(endpoint), Some(user)) =
		(seat.session_id.clone(), seat.token.clone(), seat.endpoint.clone(), bot.user.as_ref())
	else {
		return;
	};
	effects.push(Effect::Sidecar {
		bot: bot.id.clone(),
		command: VoiceCommand::Connect {
			guild_id: guild_id.to_owned(),
			channel_id: seat.channel_id.clone(),
			user_id: user.id.clone(),
			session_id,
			endpoint,
			token,
			listen: seat.listen,
		},
	});
}

/// Take a helper out of a server. `leave_voice` sends the op 4 that gives up
/// its seat; left off when Discord already took it.
fn end_seat(bot: &mut Bot, guild_id: &str, reason: LeaveReason, leave_voice: bool, effects: &mut Vec<Effect>) {
	let Some(seat) = bot.seats.remove(guild_id) else { return };
	// A sidecar that exited has nothing left to tell.
	if seat.phase == Phase::Connected && reason != LeaveReason::SidecarExited {
		effects.push(Effect::Sidecar {
			bot: bot.id.clone(),
			command: VoiceCommand::Disconnect { guild_id: guild_id.to_owned() },
		});
	}
	if leave_voice {
		effects.push(Effect::VoiceState { bot: bot.id.clone(), guild_id: guild_id.to_owned(), channel_id: None, deaf: false });
	}
	effects.push(Effect::Emit(if seat.phase == Phase::Connected {
		FleetEvent::Left { bot_id: bot.id.clone(), guild_id: guild_id.to_owned(), reason }
	} else {
		FleetEvent::JoinFailed {
			request_id: seat.request_id,
			guild_id: guild_id.to_owned(),
			reason: match reason {
				LeaveReason::Removed | LeaveReason::Moved => JoinFailure::TimedOut,
				_ => JoinFailure::BotLost,
			},
		}
	}));
}

fn end_all(bot: &mut Bot, reason: LeaveReason, effects: &mut Vec<Effect>) {
	let guilds: Vec<String> = bot.seats.keys().cloned().collect();
	for guild_id in guilds {
		end_seat(bot, &guild_id, reason, true, effects);
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn config(id: &str) -> BotConfig {
		BotConfig { id: id.into(), token: format!("token-{id}"), presence: None }
	}

	fn online(fleet: &mut Fleet, id: &str, guilds: &[&str], now: Instant) {
		fleet.on_gateway(
			id,
			GatewayEvent::Ready { user: BotUser { id: format!("user-{id}"), username: id.into(), avatar: None } },
			now,
		);
		for guild in guilds {
			fleet.on_gateway(id, GatewayEvent::GuildAvailable { guild_id: (*guild).into(), own_channel: None }, now);
		}
	}

	fn emitted(effects: &[Effect]) -> Vec<&FleetEvent> {
		effects.iter().filter_map(|effect| if let Effect::Emit(event) = effect { Some(event) } else { None }).collect()
	}

	fn seat(fleet: &mut Fleet, bot: &str, guild: &str, channel: &str, now: Instant) -> Vec<Effect> {
		let mut effects = fleet.on_gateway(
			bot,
			GatewayEvent::VoiceState { guild_id: guild.into(), channel_id: Some(channel.into()), session_id: "s".into() },
			now,
		);
		effects.extend(fleet.on_gateway(
			bot,
			GatewayEvent::VoiceServer { guild_id: guild.into(), token: "t".into(), endpoint: Some("e".into()) },
			now,
		));
		effects
	}

	fn two_bots(now: Instant) -> Fleet {
		let mut fleet = Fleet::new();
		let effects = fleet.set_bots(vec![config("a"), config("b")]);
		assert_eq!(effects.iter().filter(|e| matches!(e, Effect::Login { .. })).count(), 2);
		online(&mut fleet, "a", &["g"], now);
		online(&mut fleet, "b", &["g", "h"], now);
		fleet
	}

	#[test]
	fn the_first_free_helper_is_sent_and_reported_once_seated() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		let effects = fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		assert!(matches!(&effects[..], [Effect::VoiceState { bot, channel_id: Some(c), .. }] if bot == "a" && c == "c1"));

		let effects = seat(&mut fleet, "a", "g", "c1", now);
		assert!(effects.iter().any(|e| matches!(e, Effect::Sidecar { command: VoiceCommand::Connect { listen: false, .. }, .. })));
		assert!(matches!(emitted(&effects)[..], [FleetEvent::Joined { bot_id, user_id, .. }] if bot_id == "a" && user_id == "user-a"));

		// A second channel in the same server gets the next helper.
		let effects = fleet.join("r2".into(), "g".into(), "c2".into(), false, now);
		assert!(matches!(&effects[..], [Effect::VoiceState { bot, .. }] if bot == "b"));
		seat(&mut fleet, "b", "g", "c2", now);

		// A third has nobody left.
		let effects = fleet.join("r3".into(), "g".into(), "c3".into(), false, now);
		assert!(matches!(emitted(&effects)[..], [FleetEvent::JoinFailed { reason: JoinFailure::NoFreeBot, .. }]));
	}

	#[test]
	fn a_helper_whose_server_is_in_an_outage_is_not_chosen() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.on_gateway("a", GatewayEvent::GuildUnavailable { guild_id: "g".into() }, now);
		let effects = fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		assert!(matches!(&effects[..], [Effect::VoiceState { bot, .. }] if bot == "b"));
		// Back again, it can be chosen
		fleet.on_gateway("a", GatewayEvent::GuildAvailable { guild_id: "g".into(), own_channel: None }, now);
		let effects = fleet.join("r2".into(), "g".into(), "c2".into(), false, now);
		assert!(matches!(&effects[..], [Effect::VoiceState { bot, .. }] if bot == "a"));
	}

	#[test]
	fn a_helper_busy_in_one_server_is_free_in_another() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		seat(&mut fleet, "a", "g", "c1", now);
		fleet.join("r2".into(), "g".into(), "c2".into(), false, now);
		seat(&mut fleet, "b", "g", "c2", now);
		// b is busy in g, but h is another server.
		let effects = fleet.join("r3".into(), "h".into(), "x".into(), false, now);
		assert!(matches!(&effects[..], [Effect::VoiceState { bot, .. }] if bot == "b"));
	}

	#[test]
	fn a_moved_helper_stops_and_leaves() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		seat(&mut fleet, "a", "g", "c1", now);
		let effects = fleet.on_gateway(
			"a",
			GatewayEvent::VoiceState { guild_id: "g".into(), channel_id: Some("other".into()), session_id: "s".into() },
			now,
		);
		assert!(effects.iter().any(|e| matches!(e, Effect::Sidecar { command: VoiceCommand::Disconnect { .. }, .. })));
		assert!(effects.iter().any(|e| matches!(e, Effect::VoiceState { channel_id: None, .. })));
		assert!(matches!(emitted(&effects)[..], [FleetEvent::Left { reason: LeaveReason::Moved, .. }]));
		// And it is free again.
		let effects = fleet.join("r2".into(), "g".into(), "c9".into(), false, now);
		assert!(matches!(&effects[..], [Effect::VoiceState { bot, .. }] if bot == "a"));
	}

	#[test]
	fn a_disconnected_helper_is_freed_without_another_leave() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		seat(&mut fleet, "a", "g", "c1", now);
		let effects = fleet.on_gateway(
			"a",
			GatewayEvent::VoiceState { guild_id: "g".into(), channel_id: None, session_id: "s".into() },
			now,
		);
		assert!(!effects.iter().any(|e| matches!(e, Effect::VoiceState { .. })));
		assert!(matches!(emitted(&effects)[..], [FleetEvent::Left { reason: LeaveReason::Removed, .. }]));
	}

	#[test]
	fn the_sidecar_answering_our_own_disconnect_is_quiet() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		seat(&mut fleet, "a", "g", "c1", now);
		fleet.leave("a", "g");
		let effects =
			fleet.on_sidecar("a", VoiceEvent::Disconnected { guild_id: "g".into(), reason: ASKED_TO_LEAVE.into() }, now);
		assert!(effects.is_empty());
	}

	#[test]
	fn a_lost_voice_connection_frees_the_helper() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		seat(&mut fleet, "a", "g", "c1", now);
		let effects = fleet.on_sidecar(
			"a",
			VoiceEvent::Disconnected { guild_id: "g".into(), reason: "disconnected from the channel".into() },
			now,
		);
		// It waits for the gateway to say why.
		assert!(effects.is_empty());
		assert!(fleet.tick(now + Duration::from_millis(500)).is_empty());
		let effects = fleet.tick(now + MOVE_GRACE);
		assert!(effects.iter().any(|e| matches!(e, Effect::VoiceState { channel_id: None, .. })));
		assert!(matches!(emitted(&effects)[..], [FleetEvent::Left { reason: LeaveReason::BotGone, .. }]));
	}

	#[test]
	fn a_fresh_login_loses_the_seat_without_anyone_removing_it() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		seat(&mut fleet, "a", "g", "c1", now);
		let effects = fleet.on_gateway(
			"a",
			GatewayEvent::Ready { user: BotUser { id: "user-a".into(), username: "a".into(), avatar: None } },
			now,
		);
		assert!(matches!(emitted(&effects)[..], [FleetEvent::Left { reason: LeaveReason::BotGone, .. }]));
	}

	#[test]
	fn a_move_reported_after_the_voice_socket_closed_is_still_a_move() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		seat(&mut fleet, "a", "g", "c1", now);
		let effects = fleet.on_sidecar(
			"a",
			VoiceEvent::Disconnected { guild_id: "g".into(), reason: "disconnected from the channel".into() },
			now,
		);
		assert!(effects.is_empty());
		let later = now + Duration::from_millis(300);
		let effects = fleet.on_gateway(
			"a",
			GatewayEvent::VoiceState { guild_id: "g".into(), channel_id: Some("other".into()), session_id: "s".into() },
			later,
		);
		assert!(matches!(emitted(&effects)[..], [FleetEvent::Left { reason: LeaveReason::Moved, .. }]));
		assert!(fleet.tick(now + MOVE_GRACE).is_empty());
	}

	#[test]
	fn a_voice_server_change_during_the_grace_keeps_the_seat() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		seat(&mut fleet, "a", "g", "c1", now);
		fleet.on_sidecar(
			"a",
			VoiceEvent::Disconnected { guild_id: "g".into(), reason: "disconnected from the channel".into() },
			now,
		);
		let later = now + Duration::from_millis(300);
		fleet.on_gateway(
			"a",
			GatewayEvent::VoiceServer { guild_id: "g".into(), token: "t2".into(), endpoint: Some("e2".into()) },
			later,
		);
		assert!(fleet.tick(now + MOVE_GRACE).is_empty(), "the reconnected seat stays");
	}

	#[test]
	fn a_removal_reported_after_the_voice_socket_closed_is_a_removal() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		seat(&mut fleet, "a", "g", "c1", now);
		fleet.on_sidecar(
			"a",
			VoiceEvent::Disconnected { guild_id: "g".into(), reason: "disconnected from the channel".into() },
			now,
		);
		let effects = fleet.on_gateway(
			"a",
			GatewayEvent::VoiceState { guild_id: "g".into(), channel_id: None, session_id: "s".into() },
			now,
		);
		assert!(!effects.iter().any(|e| matches!(e, Effect::VoiceState { .. })));
		assert!(matches!(emitted(&effects)[..], [FleetEvent::Left { reason: LeaveReason::Removed, .. }]));
	}

	#[test]
	fn an_unanswered_join_times_out() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		assert!(fleet.tick(now + Duration::from_secs(1)).is_empty());
		let effects = fleet.tick(now + JOIN_TIMEOUT);
		assert!(effects.iter().any(|e| matches!(e, Effect::VoiceState { channel_id: None, .. })));
		assert!(matches!(emitted(&effects)[..], [FleetEvent::JoinFailed { reason: JoinFailure::TimedOut, .. }]));
	}

	#[test]
	fn commands_sent_while_joining_are_held_until_seated() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		let play: VoiceCommand = serde_json::from_str(r#"{"type":"play","guildId":"g","trackId":"x"}"#).unwrap();
		assert!(fleet.voice("a", play).is_empty());
		let effects = seat(&mut fleet, "a", "g", "c1", now);
		let sidecar: Vec<&VoiceCommand> =
			effects.iter().filter_map(|e| if let Effect::Sidecar { command, .. } = e { Some(command) } else { None }).collect();
		assert!(matches!(sidecar[..], [VoiceCommand::Connect { .. }, VoiceCommand::Play { .. }]));
	}

	#[test]
	fn the_bot_cannot_connect_a_helper_itself() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		let connect: VoiceCommand = serde_json::from_str(
			r#"{"type":"connect","guildId":"g","channelId":"c","userId":"u","sessionId":"s","endpoint":"e","token":"t"}"#,
		)
		.unwrap();
		assert!(matches!(emitted(&fleet.voice("a", connect))[..], [FleetEvent::Error { .. }]));
	}

	#[test]
	fn a_helper_left_sitting_from_before_is_stood_down_and_then_joins() {
		let now = Instant::now();
		let mut fleet = Fleet::new();
		fleet.set_bots(vec![config("a")]);
		fleet.on_gateway(
			"a",
			GatewayEvent::Ready { user: BotUser { id: "ua".into(), username: "a".into(), avatar: None } },
			now,
		);
		let effects =
			fleet.on_gateway("a", GatewayEvent::GuildAvailable { guild_id: "g".into(), own_channel: Some("old".into()) }, now);
		assert!(matches!(&effects[..], [Effect::VoiceState { channel_id: None, .. }]));
		// Asked to join before the leave lands: it waits for the leave.
		let effects = fleet.join("r".into(), "g".into(), "new".into(), false, now);
		assert!(matches!(&effects[..], [Effect::VoiceState { channel_id: None, .. }]));
		let effects = fleet.on_gateway(
			"a",
			GatewayEvent::VoiceState { guild_id: "g".into(), channel_id: None, session_id: "s".into() },
			now,
		);
		assert!(matches!(&effects[..], [Effect::VoiceState { channel_id: Some(c), .. }] if c == "new"));
	}

	#[test]
	fn dropping_a_helper_frees_its_seats_and_logs_it_out() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		seat(&mut fleet, "a", "g", "c1", now);
		let effects = fleet.set_bots(vec![config("b")]);
		assert!(effects.iter().any(|e| matches!(e, Effect::Logout { bot } if bot == "a")));
		assert!(matches!(emitted(&effects)[..], [FleetEvent::Left { reason: LeaveReason::BotGone, .. }]));
		assert!(!effects.iter().any(|e| matches!(e, Effect::Login { .. })));
		assert_eq!(fleet.status().len(), 1);
	}

	#[test]
	fn a_new_token_logs_in_again() {
		let mut fleet = Fleet::new();
		fleet.set_bots(vec![config("a")]);
		let effects = fleet.set_bots(vec![BotConfig { id: "a".into(), token: "new".into(), presence: None }]);
		assert!(matches!(&effects[..], [Effect::Logout { .. }, Effect::Login { token, .. }] if token == "new"));
	}

	#[test]
	fn a_new_presence_is_sent_live_without_logging_in_again() {
		use crate::protocol::{Activity, ActivityKind, PresenceStatus};
		let now = Instant::now();
		let mut fleet = Fleet::new();
		fleet.set_bots(vec![config("a")]);
		online(&mut fleet, "a", &["g"], now);
		fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		seat(&mut fleet, "a", "g", "c1", now);
		let presence = Presence {
			status: PresenceStatus::Idle,
			activity: Some(Activity { kind: ActivityKind::Listening, text: "music".into(), url: None }),
		};
		let mut changed = config("a");
		changed.presence = Some(presence.clone());
		let effects = fleet.set_bots(vec![changed.clone()]);
		assert!(!effects.iter().any(|e| matches!(e, Effect::Emit(_))));
		assert!(matches!(&effects[..], [Effect::Presence { bot, presence: Some(p) }] if bot == "a" && *p == presence));
		// Still seated: a presence change does not touch voice.
		assert_eq!(fleet.status()[0].seats.len(), 1);
		// The same again sends nothing.
		assert!(fleet.set_bots(vec![changed]).iter().all(|e| !matches!(e, Effect::Presence { .. })));
		// A new token logs in with the presence it has.
		let mut relogin = config("a");
		relogin.token = "new".into();
		relogin.presence = Some(presence.clone());
		let effects = fleet.set_bots(vec![relogin]);
		assert!(effects.iter().any(|e| matches!(e, Effect::Login { presence: Some(p), .. } if *p == presence)));
	}

	#[test]
	fn a_sidecar_exit_frees_every_seat_it_held() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.join("r1".into(), "h".into(), "x".into(), false, now);
		seat(&mut fleet, "b", "h", "x", now);
		let effects = fleet.on_sidecar_exited("b");
		assert!(!effects.iter().any(|e| matches!(e, Effect::Sidecar { .. })));
		assert_eq!(emitted(&effects).len(), 1);
		assert!(emitted(&effects).iter().all(|e| matches!(e, FleetEvent::Left { reason: LeaveReason::SidecarExited, .. })));
	}

	#[test]
	fn status_lists_joining_seats_as_not_ready() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.take_dirty();
		fleet.join("r1".into(), "g".into(), "c1".into(), false, now);
		assert!(fleet.take_dirty());
		assert_eq!(fleet.status()[0].seats, vec![SeatStatus { guild_id: "g".into(), channel_id: "c1".into(), ready: false }]);
		seat(&mut fleet, "a", "g", "c1", now);
		fleet.on_sidecar("a", VoiceEvent::Ready { guild_id: "g".into(), dave_version: 1 }, now);
		let status = &fleet.status()[0];
		assert_eq!(status.seats, vec![SeatStatus { guild_id: "g".into(), channel_id: "c1".into(), ready: true }]);
		assert_eq!(status.user_id.as_deref(), Some("user-a"));
	}

	#[test]
	fn a_helper_listens_where_voice_commands_are_on_and_keeps_it_across_a_reconnect() {
		let now = Instant::now();
		let mut fleet = two_bots(now);
		fleet.join("r1".into(), "g".into(), "c1".into(), true, now);
		let effects = seat(&mut fleet, "a", "g", "c1", now);
		assert!(effects.iter().any(|e| matches!(e, Effect::Sidecar { command: VoiceCommand::Connect { listen: true, .. }, .. })));

		// Turned off from the dashboard while seated: passed on, and kept.
		let effects = fleet.voice("a", VoiceCommand::SetListen { guild_id: "g".into(), listen: false });
		assert!(matches!(
			&effects[..],
			[Effect::VoiceState { channel_id: Some(_), deaf: true, .. }, Effect::Sidecar { command: VoiceCommand::SetListen { listen: false, .. }, .. }]
		));
		let effects = fleet.on_gateway(
			"a",
			GatewayEvent::VoiceServer { guild_id: "g".into(), token: "t2".into(), endpoint: Some("e2".into()) },
			now,
		);
		assert!(effects.iter().any(|e| matches!(e, Effect::Sidecar { command: VoiceCommand::Connect { listen: false, .. }, .. })));
	}
}
