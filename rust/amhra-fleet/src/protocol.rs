//! The wire between the TypeScript bot and `amhra-fleet`.
//!
//! Same framing as the sidecar's (a `u32` big-endian length, then JSON), so the
//! bot reads both with one decoder. Exported to TypeScript as declarations by
//! `cargo test`, into `bindings/fleet.d.ts`.
//!
//! The fleet owns the helper bots: their logins, which one is free, joining and
//! leaving voice. The bot owns everything a user sees — queues, messages,
//! settings — and drives a helper's playback with the sidecar's own commands,
//! wrapped in [`FleetCommand::Voice`].

use amhra_sidecar::protocol::{Command as VoiceCommand, Event as VoiceEvent};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Bumped when a change would break an older bot talking to a newer fleet.
pub const FLEET_PROTOCOL_VERSION: u32 = 1;

/// One helper the bot wants logged in.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "fleet.d.ts")]
pub struct BotConfig {
	/// The bot's own id for this helper (its database row), not Discord's.
	pub id: String,
	pub token: String,
	/// How the helper shows in Discord's member list. Absent means online
	/// with no activity. A change with the same token is sent live (op 3),
	/// without logging in again.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	#[ts(optional)]
	pub presence: Option<Presence>,
}

/// The dot by a bot's name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "fleet.d.ts")]
pub enum PresenceStatus {
	Online,
	Idle,
	Dnd,
	Invisible,
}

/// The line under a bot's name: "Playing …", "Listening to …", a custom status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "fleet.d.ts")]
pub enum ActivityKind {
	Playing,
	/// Needs a Twitch or YouTube `url`, or Discord shows it as Playing.
	Streaming,
	Listening,
	Watching,
	/// Just the text, with no verb in front.
	Custom,
	Competing,
}

impl ActivityKind {
	/// Discord's number for it.
	pub fn code(self) -> u8 {
		match self {
			Self::Playing => 0,
			Self::Streaming => 1,
			Self::Listening => 2,
			Self::Watching => 3,
			Self::Custom => 4,
			Self::Competing => 5,
		}
	}
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "fleet.d.ts")]
pub struct Activity {
	pub kind: ActivityKind,
	pub text: String,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	#[ts(optional)]
	pub url: Option<String>,
}

/// A helper's status and activity.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "fleet.d.ts")]
pub struct Presence {
	pub status: PresenceStatus,
	pub activity: Option<Activity>,
}

impl Presence {
	/// The `d` of a gateway op 3, which is also identify's `presence`.
	pub fn gateway_payload(&self) -> serde_json::Value {
		let status = match self.status {
			PresenceStatus::Online => "online",
			PresenceStatus::Idle => "idle",
			PresenceStatus::Dnd => "dnd",
			PresenceStatus::Invisible => "invisible",
		};
		let activities: Vec<serde_json::Value> = self
			.activity
			.iter()
			.filter(|activity| !activity.text.trim().is_empty())
			.map(|activity| {
				let mut value = if activity.kind == ActivityKind::Custom {
					// Discord shows a custom status's `state`; `name` must be this.
					serde_json::json!({ "type": 4, "name": "Custom Status", "state": activity.text })
				} else {
					serde_json::json!({ "type": activity.kind.code(), "name": activity.text })
				};
				if activity.kind == ActivityKind::Streaming
					&& let Some(url) = &activity.url
				{
					value["url"] = serde_json::Value::String(url.clone());
				}
				value
			})
			.collect();
		serde_json::json!({ "since": null, "activities": activities, "status": status, "afk": false })
	}
}

/// What the bot asks the fleet to do.
#[derive(Debug, Clone, Deserialize, Serialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export, export_to = "fleet.d.ts")]
pub enum FleetCommand {
	/// The helpers to keep logged in, replacing the list before. New ones log
	/// in, missing ones leave every channel and log out, and one whose token
	/// changed logs in again. Order is preference: the first free one plays.
	#[serde(rename_all = "camelCase")]
	SetBots { bots: Vec<BotConfig> },
	/// Find a free helper in this server and seat it in this channel. Answered
	/// with `Joined` or `JoinFailed` carrying the same `request_id`.
	#[serde(rename_all = "camelCase")]
	Join {
		request_id: String,
		guild_id: String,
		channel_id: String,
		/// Voice commands are on in this server: the helper listens for the
		/// wake word, as the main bot does. Absent means no.
		#[serde(default)]
		listen: bool,
	},
	/// Take a helper out of a server's voice. Answered with `Left`.
	#[serde(rename_all = "camelCase")]
	Leave { bot_id: String, guild_id: String },
	/// A playback command for one helper's sidecar. `connect`, `disconnect`
	/// and `shutdown` are the fleet's own and are refused here.
	#[serde(rename_all = "camelCase")]
	Voice { bot_id: String, command: VoiceCommand },
	/// Ask for one `Bots` event now.
	ListBots,
	/// Leave every channel, log every helper out and exit.
	Shutdown,
}

/// A helper's login, as the dashboard shows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "fleet.d.ts")]
pub enum BotState {
	/// Logging in, or back in after a dropped connection.
	Connecting,
	Online,
	/// Discord refused the login (a wrong token, or intents it will not
	/// give); it will not be tried again until the token changes.
	Failed,
}

/// Where a helper is sitting, or is being sent, in one server.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "fleet.d.ts")]
pub struct SeatStatus {
	pub guild_id: String,
	pub channel_id: String,
	/// Audio can flow: the voice connection is up. False while still joining.
	pub ready: bool,
}

/// One helper, for `Bots`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "fleet.d.ts")]
pub struct BotStatus {
	pub id: String,
	pub state: BotState,
	/// Why it failed, or why it is reconnecting.
	pub error: Option<String>,
	/// Discord's id for the bot user, known once logged in. Also its
	/// application id, which is what an invite link needs.
	pub user_id: Option<String>,
	pub username: Option<String>,
	/// The avatar hash, for `cdn.discordapp.com/avatars/<user>/<hash>.png`.
	pub avatar: Option<String>,
	/// The servers it is in.
	pub guild_ids: Vec<String>,
	pub seats: Vec<SeatStatus>,
}

/// Why a helper left a channel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "fleet.d.ts")]
pub enum LeaveReason {
	/// The bot asked, with `Leave`.
	Asked,
	/// Someone moved it to another channel. It stops rather than follows.
	Moved,
	/// Someone disconnected it, or it is no longer in the server.
	Removed,
	/// Its sidecar exited; the music it was playing is gone.
	SidecarExited,
	/// Its login was dropped from `SetBots`, renewed or lost for good, or its
	/// voice connection ended with nobody removing it.
	BotGone,
}

/// Why no helper could be seated.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "fleet.d.ts")]
pub enum JoinFailure {
	/// Every helper in the server is already playing there, or none is in it.
	NoFreeBot,
	/// Discord did not answer the join in time.
	TimedOut,
	/// The helper picked lost its login or its sidecar before it was seated.
	BotLost,
}

/// What the fleet reports back.
#[derive(Debug, Clone, Deserialize, Serialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export, export_to = "fleet.d.ts")]
pub enum FleetEvent {
	#[serde(rename_all = "camelCase")]
	Hello { version: u32, pid: u32 },
	/// Every helper. Sent whenever any of it changes, and on `ListBots`.
	#[serde(rename_all = "camelCase")]
	Bots { bots: Vec<BotStatus> },
	/// A helper was picked and asked to join. Playback commands sent from now
	/// on are held by its sidecar until the voice connection is up.
	#[serde(rename_all = "camelCase")]
	Joined {
		request_id: String,
		bot_id: String,
		/// The helper's Discord user id.
		user_id: String,
		guild_id: String,
		channel_id: String,
	},
	#[serde(rename_all = "camelCase")]
	JoinFailed {
		request_id: String,
		guild_id: String,
		reason: JoinFailure,
	},
	/// A helper is out of a server's voice and free again there.
	#[serde(rename_all = "camelCase")]
	Left {
		bot_id: String,
		guild_id: String,
		reason: LeaveReason,
	},
	/// Something one helper's sidecar reported, as it reported it.
	#[serde(rename_all = "camelCase")]
	Voice { bot_id: String, event: VoiceEvent },
	#[serde(rename_all = "camelCase")]
	Error { bot_id: Option<String>, message: String },
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_voice_command_carries_the_sidecars_own_shape() {
		let json = r#"{"type":"voice","botId":"b1","command":{"type":"play","guildId":"g","trackId":"x"}}"#;
		let command: FleetCommand = serde_json::from_str(json).unwrap();
		let FleetCommand::Voice { bot_id, command } = command else { panic!("wrong variant") };
		assert_eq!(bot_id, "b1");
		assert!(matches!(command, VoiceCommand::Play { ref guild_id, .. } if guild_id == "g"));
	}

	#[test]
	fn events_are_camel_case_and_tagged() {
		let event = FleetEvent::Left {
			bot_id: "b".into(),
			guild_id: "g".into(),
			reason: LeaveReason::SidecarExited,
		};
		let json = serde_json::to_string(&event).unwrap();
		assert_eq!(json, r#"{"type":"left","botId":"b","guildId":"g","reason":"sidecarExited"}"#);
	}

	#[test]
	fn a_custom_status_is_sent_as_discord_wants_it() {
		let presence = Presence {
			status: PresenceStatus::Dnd,
			activity: Some(Activity { kind: ActivityKind::Custom, text: "Busy".into(), url: None }),
		};
		assert_eq!(
			presence.gateway_payload(),
			serde_json::json!({
				"since": null,
				"activities": [{ "type": 4, "name": "Custom Status", "state": "Busy" }],
				"status": "dnd",
				"afk": false,
			})
		);
		let listening = Presence {
			status: PresenceStatus::Online,
			activity: Some(Activity { kind: ActivityKind::Listening, text: "/play".into(), url: None }),
		};
		assert_eq!(listening.gateway_payload()["activities"][0], serde_json::json!({ "type": 2, "name": "/play" }));
		let blank = Presence {
			status: PresenceStatus::Idle,
			activity: Some(Activity { kind: ActivityKind::Playing, text: "  ".into(), url: None }),
		};
		assert_eq!(blank.gateway_payload()["activities"], serde_json::json!([]));
	}

	#[test]
	fn a_config_without_presence_still_reads() {
		let config: BotConfig = serde_json::from_str(r#"{"id":"a","token":"t"}"#).unwrap();
		assert_eq!(config.presence, None);
	}

	#[test]
	fn unknown_commands_are_refused() {
		assert!(serde_json::from_str::<FleetCommand>(r#"{"type":"explode"}"#).is_err());
	}
}
