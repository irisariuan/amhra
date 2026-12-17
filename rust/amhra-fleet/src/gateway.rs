//! A helper's main gateway connection: just enough of Discord's gateway (v10)
//! to know which servers the helper is in and to join and leave voice.
//!
//! It asks for two intents, `GUILDS` and `GUILD_VOICE_STATES`, neither
//! privileged, so a helper needs nothing switched on in the developer portal.
//! It reports only the events the fleet acts on and keeps the session itself:
//! heartbeats, resuming after a drop, and identifying again when Discord says
//! the session is gone.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;

use crate::protocol::Presence;

/// `GUILDS | GUILD_VOICE_STATES`.
pub const INTENTS: u64 = (1 << 0) | (1 << 7);
const DEFAULT_URL: &str = "wss://gateway.discord.gg";
const QUERY: &str = "/?v=10&encoding=json";
const MAX_BACKOFF: Duration = Duration::from_secs(60);

/// The bot user a helper logged in as.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct BotUser {
	pub id: String,
	pub username: String,
	#[serde(default)]
	pub avatar: Option<String>,
}

/// What a gateway reports to the fleet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GatewayEvent {
	/// Logged in (a fresh session, not a resume).
	Ready { user: BotUser },
	/// Back after a drop, with nothing missed.
	Resumed,
	/// The helper's own name or avatar changed.
	UserUpdate { user: BotUser },
	/// In a server, with where the helper is sitting there now, if anywhere.
	GuildAvailable { guild_id: String, own_channel: Option<String> },
	/// Out of a server.
	GuildGone { guild_id: String },
	/// A server in an outage: still in it, but not a place to send anyone
	/// until GUILD_CREATE says it is back.
	GuildUnavailable { guild_id: String },
	/// The helper's own voice state changed in a server.
	VoiceState {
		guild_id: String,
		channel_id: Option<String>,
		session_id: String,
	},
	/// A voice server for the helper, answering a join or moving it.
	VoiceServer {
		guild_id: String,
		token: String,
		endpoint: Option<String>,
	},
	/// The connection dropped and is being made again.
	Reconnecting { reason: String },
	/// Discord refused the login for good.
	Failed { reason: String },
}

/// An op 4: the server, the channel (`None` to leave) and whether deafened.
type VoiceOp = (String, Option<String>, bool);

enum Outbound {
	VoiceState { guild_id: String, channel_id: Option<String>, deaf: bool },
	Presence(Option<Presence>),
	Close,
}

/// Talks to one helper's gateway task. Dropping it closes the connection.
#[derive(Debug, Clone)]
pub struct GatewayHandle {
	outbound: mpsc::UnboundedSender<Outbound>,
}

impl std::fmt::Debug for Outbound {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			Self::VoiceState { guild_id, channel_id, deaf } => write!(f, "VoiceState({guild_id}, {channel_id:?}, deaf {deaf})"),
			Self::Presence(presence) => write!(f, "Presence({presence:?})"),
			Self::Close => write!(f, "Close"),
		}
	}
}

impl GatewayHandle {
	/// Op 4: sit in `channel_id`, or leave the server's voice with `None`.
	/// Deafened where voice commands are off: a helper hears its name only
	/// where they are on.
	pub fn voice_state(&self, guild_id: &str, channel_id: Option<&str>, deaf: bool) {
		let _ = self.outbound.send(Outbound::VoiceState {
			guild_id: guild_id.to_owned(),
			channel_id: channel_id.map(str::to_owned),
			deaf,
		});
	}

	/// Op 3: show this status and activity now, and on every later login.
	pub fn presence(&self, presence: Option<Presence>) {
		let _ = self.outbound.send(Outbound::Presence(presence));
	}

	pub fn close(&self) {
		let _ = self.outbound.send(Outbound::Close);
	}
}

/// Start a helper's gateway. Events arrive on `events` tagged with `tag`.
pub fn connect<T: Clone + Send + Sync + 'static>(
	token: String,
	presence: Option<Presence>,
	tag: T,
	events: mpsc::UnboundedSender<(T, GatewayEvent)>,
) -> GatewayHandle {
	amhra_voice::gateway::install_default_crypto_provider();
	let (outbound, rx) = mpsc::unbounded_channel();
	tokio::spawn(run(token, presence, rx, move |event| {
		let _ = events.send((tag.clone(), event));
	}));
	GatewayHandle { outbound }
}

/// What the session keeps across reconnects.
#[derive(Default)]
struct Resume {
	session_id: Option<String>,
	url: Option<String>,
	seq: Option<u64>,
	/// The helper's user id, from `READY`, to pick its own voice states out.
	user_id: Option<String>,
}

/// How a connection ended.
#[derive(Debug, PartialEq, Eq)]
enum End {
	/// The fleet asked.
	Closed,
	/// Come back and resume.
	Resume(String),
	/// Come back and identify from scratch.
	Reidentify(String),
	/// Do not come back.
	Fatal(String),
}

async fn run(
	token: String,
	mut presence: Option<Presence>,
	mut outbound: mpsc::UnboundedReceiver<Outbound>,
	emit: impl Fn(GatewayEvent) + Send + Sync,
) {
	let mut resume = Resume::default();
	let mut backoff = Duration::from_secs(1);
	// Op 4s waiting for a session that has identified or resumed.
	let mut held: Vec<VoiceOp> = Vec::new();
	loop {
		let end = session(&token, &mut presence, &mut outbound, &emit, &mut resume, &mut backoff, &mut held).await;
		match end {
			End::Closed => return,
			End::Fatal(reason) => {
				emit(GatewayEvent::Failed { reason });
				// Keep the receiver alive until the fleet closes us, so its
				// sends do not error, but do nothing more.
				while let Some(message) = outbound.recv().await {
					if matches!(message, Outbound::Close) {
						return;
					}
				}
				return;
			}
			End::Resume(reason) => emit(GatewayEvent::Reconnecting { reason }),
			End::Reidentify(reason) => {
				resume = Resume::default();
				emit(GatewayEvent::Reconnecting { reason });
			}
		}
		// Joins queued while down are stale: one would be answered by a
		// session that no longer expects it, and the fleet times them out.
		// Leaves are kept, so a helper told to go does not stay sitting.
		while let Ok(message) = outbound.try_recv() {
			match message {
				Outbound::Close => return,
				Outbound::VoiceState { guild_id, channel_id, deaf } => held.push((guild_id, channel_id, deaf)),
				// Sent with the next identify, or after the resume.
				Outbound::Presence(next) => presence = next,
			}
		}
		held = keep_leaves(std::mem::take(&mut held));
		tokio::time::sleep(backoff).await;
		backoff = (backoff * 2).min(MAX_BACKOFF);
	}
}

#[derive(Deserialize)]
struct Frame {
	op: u8,
	#[serde(default)]
	d: Value,
	#[serde(default)]
	s: Option<u64>,
	#[serde(default)]
	t: Option<String>,
}

async fn session(
	token: &str,
	presence: &mut Option<Presence>,
	outbound: &mut mpsc::UnboundedReceiver<Outbound>,
	emit: &(impl Fn(GatewayEvent) + Sync),
	resume: &mut Resume,
	backoff: &mut Duration,
	held: &mut Vec<VoiceOp>,
) -> End {
	let base = resume.url.clone().unwrap_or_else(|| DEFAULT_URL.to_owned());
	let url = format!("{}{QUERY}", base.trim_end_matches('/'));
	let mut socket = match tokio_tungstenite::connect_async(&url).await {
		Ok((socket, _)) => socket,
		Err(error) => return End::Resume(format!("connect: {error}")),
	};

	let mut heartbeat = tokio::time::interval(Duration::from_secs(3600));
	heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
	let mut started = false;
	let mut acked = true;
	// Op 4 before identify or resume is refused with close code 4003.
	let mut identified = false;

	macro_rules! send {
		($value:expr) => {
			if let Err(error) = socket.send(Message::Text($value.to_string().into())).await {
				return End::Resume(format!("send: {error}"));
			}
		};
	}
	macro_rules! voice_state {
		($guild_id:expr, $channel_id:expr, $deaf:expr) => {
			send!(json!({
				"op": 4,
				"d": {
					"guild_id": $guild_id,
					"channel_id": $channel_id,
					"self_mute": false,
					// Deafened only where voice commands are off: a deafened
					// bot is sent nobody's audio, so it could not hear its name.
					"self_deaf": $deaf,
				}
			}))
		};
	}

	loop {
		tokio::select! {
			_ = heartbeat.tick(), if started => {
				if !acked {
					// A connection that stopped answering is a zombie: drop it
					// and resume rather than wait on it forever.
					let _ = socket.close(None).await;
					return End::Resume("heartbeat not acknowledged".into());
				}
				acked = false;
				send!(json!({ "op": 1, "d": resume.seq }));
			}
			message = outbound.recv() => match message {
				Some(Outbound::VoiceState { guild_id, channel_id, deaf }) => {
					if identified {
						voice_state!(guild_id, channel_id, deaf);
					} else {
						held.push((guild_id, channel_id, deaf));
					}
				}
				Some(Outbound::Presence(next)) => {
					*presence = next;
					if identified {
						send!(json!({ "op": 3, "d": presence_payload(presence) }));
					}
				}
				Some(Outbound::Close) | None => {
					let _ = socket.close(None).await;
					return End::Closed;
				}
			},
			message = socket.next() => {
				let message = match message {
					Some(Ok(message)) => message,
					Some(Err(error)) => return End::Resume(format!("read: {error}")),
					None => return End::Resume("stream ended".into()),
				};
				let text = match message {
					Message::Text(text) => text,
					Message::Close(frame) => return classify_close(frame.as_ref()),
					_ => continue,
				};
				let Ok(frame) = serde_json::from_str::<Frame>(text.as_str()) else { continue };
				if let Some(seq) = frame.s {
					resume.seq = Some(seq);
				}
				match frame.op {
					// Hello: start the heartbeat, then log in or resume.
					10 => {
						let interval = frame.d.get("heartbeat_interval").and_then(Value::as_f64).unwrap_or(41_250.0);
						let period = Duration::from_secs_f64((interval / 1000.0).max(1.0));
						heartbeat = tokio::time::interval_at(tokio::time::Instant::now() + period.mul_f64(jitter()), period);
						heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
						started = true;
						match (&resume.session_id, resume.seq) {
							(Some(session_id), Some(seq)) => send!(json!({
								"op": 6,
								"d": { "token": token, "session_id": session_id, "seq": seq }
							})),
							_ => send!(json!({
								"op": 2,
								"d": {
									"token": token,
									"intents": INTENTS,
									"properties": { "os": std::env::consts::OS, "browser": "amhra-fleet", "device": "amhra-fleet" },
									"presence": presence_payload(presence),
								}
							})),
						}
					}
					11 => acked = true,
					1 => send!(json!({ "op": 1, "d": resume.seq })),
					7 => {
						let _ = socket.close(None).await;
						return End::Resume("asked to reconnect".into());
					}
					9 => {
						let resumable = frame.d.as_bool().unwrap_or(false);
						let _ = socket.close(None).await;
						return if resumable {
							End::Resume("session invalidated (resumable)".into())
						} else {
							End::Reidentify("session invalidated".into())
						};
					}
					0 => {
						let Some(kind) = frame.t.as_deref() else { continue };
						if kind == "READY" {
							resume.session_id = frame.d.get("session_id").and_then(Value::as_str).map(str::to_owned);
							resume.url = frame.d.get("resume_gateway_url").and_then(Value::as_str).map(str::to_owned);
							resume.user_id = frame.d.get("user").and_then(|user| user.get("id")).and_then(Value::as_str).map(str::to_owned);
							*backoff = Duration::from_secs(1);
						} else if kind == "RESUMED" {
							*backoff = Duration::from_secs(1);
						}
						if let Some(event) = dispatch(kind, &frame.d, resume.user_id.as_deref()) {
							emit(event);
						}
						if kind == "READY" || kind == "RESUMED" {
							// A change made while the connection was down, a cleared one
							// too, or one that came between identify and READY.
							send!(json!({ "op": 3, "d": presence_payload(presence) }));
						}
						if kind == "READY" || kind == "RESUMED" {
							identified = true;
							while let Some((guild_id, channel_id, deaf)) = held.first().cloned() {
								voice_state!(guild_id, channel_id, deaf);
								held.remove(0);
							}
						}
					}
					_ => {}
				}
			}
		}
	}
}

/// An op 3's `d`: the chosen presence, or plain online with no activity.
fn presence_payload(presence: &Option<Presence>) -> Value {
	match presence {
		Some(presence) => presence.gateway_payload(),
		None => json!({ "since": null, "activities": [], "status": "online", "afk": false }),
	}
}

/// The leaves among ops held over a dropped connection, one per server.
fn keep_leaves(held: Vec<VoiceOp>) -> Vec<VoiceOp> {
	let mut leaves: Vec<VoiceOp> = Vec::new();
	for (guild_id, channel_id, _) in held {
		if channel_id.is_none() && !leaves.iter().any(|(seen, _, _)| *seen == guild_id) {
			leaves.push((guild_id, None, false));
		}
	}
	leaves
}

/// Turn one dispatch into the event the fleet wants, if it wants one.
/// `own_id` is the helper's user id, known from `READY` on.
pub(crate) fn dispatch(kind: &str, data: &Value, own_id: Option<&str>) -> Option<GatewayEvent> {
	let string = |value: &Value, key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
	match kind {
		"READY" => {
			let user = serde_json::from_value::<BotUser>(data.get("user")?.clone()).ok()?;
			Some(GatewayEvent::Ready { user })
		}
		"RESUMED" => Some(GatewayEvent::Resumed),
		"USER_UPDATE" => {
			let user = serde_json::from_value::<BotUser>(data.clone()).ok()?;
			// Only the helper's own user is ever sent, but check anyway.
			if own_id.is_some_and(|own| own != user.id) {
				return None;
			}
			Some(GatewayEvent::UserUpdate { user })
		}
		"GUILD_CREATE" => {
			if data.get("unavailable").and_then(Value::as_bool) == Some(true) {
				return None;
			}
			let guild_id = string(data, "id")?;
			// Only members in voice are listed, so this is short.
			let own_channel = own_id.and_then(|own| {
				data.get("voice_states")?
					.as_array()?
					.iter()
					.find(|state| state.get("user_id").and_then(Value::as_str) == Some(own))
					.and_then(|state| string(state, "channel_id"))
			});
			Some(GatewayEvent::GuildAvailable { guild_id, own_channel })
		}
		"GUILD_DELETE" => {
			// An outage, not a kick: the helper is still in the server and
			// Discord sends GUILD_CREATE when it is back.
			if data.get("unavailable").and_then(Value::as_bool) == Some(true) {
				return Some(GatewayEvent::GuildUnavailable { guild_id: string(data, "id")? });
			}
			Some(GatewayEvent::GuildGone { guild_id: string(data, "id")? })
		}
		"VOICE_STATE_UPDATE" => {
			if data.get("user_id").and_then(Value::as_str) != Some(own_id?) {
				return None;
			}
			Some(GatewayEvent::VoiceState {
				guild_id: string(data, "guild_id")?,
				channel_id: string(data, "channel_id"),
				session_id: string(data, "session_id")?,
			})
		}
		"VOICE_SERVER_UPDATE" => Some(GatewayEvent::VoiceServer {
			guild_id: string(data, "guild_id")?,
			token: string(data, "token")?,
			endpoint: string(data, "endpoint"),
		}),
		_ => None,
	}
}

fn classify_close(frame: Option<&CloseFrame>) -> End {
	let Some(frame) = frame else { return End::Resume("closed without a code".into()) };
	let code = u16::from(frame.code);
	let reason = format!("closed {code}: {}", frame.reason);
	match code {
		// Authentication failed, invalid shard, sharding required, invalid
		// API version, invalid intents, disallowed intents.
		4004 | 4010 | 4011 | 4012 | 4013 | 4014 => End::Fatal(reason),
		// Invalid seq, session timed out.
		4007 | 4009 => End::Reidentify(reason),
		_ => End::Resume(reason),
	}
}

/// A fraction in [0, 1) for the first heartbeat, as Discord asks, without a
/// random number crate: the clock's nanoseconds are spread enough.
fn jitter() -> f64 {
	let nanos = std::time::SystemTime::now()
		.duration_since(std::time::UNIX_EPOCH)
		.map(|d| d.subsec_nanos())
		.unwrap_or(0);
	f64::from(nanos) / 1e9
}

#[cfg(test)]
mod tests {
	use super::*;
	use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

	#[test]
	fn only_the_helpers_own_voice_states_are_reported() {
		let mine = json!({ "guild_id": "g", "channel_id": "c", "user_id": "me", "session_id": "s" });
		let theirs = json!({ "guild_id": "g", "channel_id": "c", "user_id": "you", "session_id": "s" });
		assert_eq!(
			dispatch("VOICE_STATE_UPDATE", &mine, Some("me")),
			Some(GatewayEvent::VoiceState { guild_id: "g".into(), channel_id: Some("c".into()), session_id: "s".into() })
		);
		assert_eq!(dispatch("VOICE_STATE_UPDATE", &theirs, Some("me")), None);
		assert_eq!(dispatch("VOICE_STATE_UPDATE", &mine, None), None);
		let left = json!({ "guild_id": "g", "channel_id": null, "user_id": "me", "session_id": "s" });
		assert!(matches!(
			dispatch("VOICE_STATE_UPDATE", &left, Some("me")),
			Some(GatewayEvent::VoiceState { channel_id: None, .. })
		));
	}

	#[test]
	fn a_guild_says_where_the_helper_already_sits() {
		let guild = json!({
			"id": "g",
			"voice_states": [
				{ "user_id": "you", "channel_id": "a" },
				{ "user_id": "me", "channel_id": "b" },
			]
		});
		assert_eq!(
			dispatch("GUILD_CREATE", &guild, Some("me")),
			Some(GatewayEvent::GuildAvailable { guild_id: "g".into(), own_channel: Some("b".into()) })
		);
		let outage = json!({ "id": "g", "unavailable": true });
		assert_eq!(dispatch("GUILD_CREATE", &outage, Some("me")), None);
	}

	#[test]
	fn a_new_name_or_avatar_is_reported() {
		let user = json!({ "id": "me", "username": "Amhra Helper", "avatar": "abc" });
		assert_eq!(
			dispatch("USER_UPDATE", &user, Some("me")),
			Some(GatewayEvent::UserUpdate {
				user: BotUser { id: "me".into(), username: "Amhra Helper".into(), avatar: Some("abc".into()) }
			})
		);
		assert_eq!(dispatch("USER_UPDATE", &user, Some("someone else")), None);
	}

	#[test]
	fn a_server_outage_is_not_a_removal() {
		let outage = json!({ "id": "g", "unavailable": true });
		assert_eq!(
			dispatch("GUILD_DELETE", &outage, Some("me")),
			Some(GatewayEvent::GuildUnavailable { guild_id: "g".into() })
		);
		let kicked = json!({ "id": "g" });
		assert_eq!(dispatch("GUILD_DELETE", &kicked, Some("me")), Some(GatewayEvent::GuildGone { guild_id: "g".into() }));
		let kicked = json!({ "id": "g", "unavailable": false });
		assert_eq!(dispatch("GUILD_DELETE", &kicked, Some("me")), Some(GatewayEvent::GuildGone { guild_id: "g".into() }));
	}

	#[test]
	fn only_leaves_survive_a_dropped_connection() {
		let held = vec![
			("g".to_owned(), Some("c".to_owned()), false),
			("g".to_owned(), None, false),
			("h".to_owned(), None, false),
			("g".to_owned(), None, false),
			("i".to_owned(), Some("c".to_owned()), true),
		];
		assert_eq!(keep_leaves(held), vec![("g".to_owned(), None, false), ("h".to_owned(), None, false)]);
	}

	#[test]
	fn a_wrong_token_is_not_retried() {
		let close = |code: u16| classify_close(Some(&CloseFrame { code: CloseCode::from(code), reason: "".into() }));
		assert!(matches!(close(4004), End::Fatal(_)));
		assert!(matches!(close(4014), End::Fatal(_)));
		assert!(matches!(close(4009), End::Reidentify(_)));
		assert!(matches!(close(1001), End::Resume(_)));
		assert!(matches!(classify_close(None), End::Resume(_)));
	}
}
