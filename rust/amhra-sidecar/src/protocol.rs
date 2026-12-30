//! The wire between the TypeScript bot and this process.
//!
//! Defined once, here, and exported to TypeScript as declarations so the two
//! sides cannot drift. JSON rather than a packed format: the traffic is user
//! actions plus a position tick per second, so legibility is worth more than
//! bytes — this pipe can be read with `cat` when something is wrong.
//!
//! Frames are length-prefixed (`u32` big-endian, then that many bytes of JSON)
//! because a pipe is a byte stream with no message boundaries of its own, and
//! newline framing would break the moment a title contained one.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Length prefix width. A control frame is never near this large; the cap
/// exists so a desynchronised stream fails instead of allocating wildly.
pub const MAX_FRAME_LEN: u32 = 1 << 20;

/// What the bot asks this process to do.
#[derive(Debug, Clone, Deserialize, Serialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export, export_to = "protocol.d.ts")]
pub enum Command {
	/// Join a voice channel. The four connection fields come from the main
	/// gateway, which stays on the TypeScript side.
	#[serde(rename_all = "camelCase")]
	Connect {
		guild_id: String,
		channel_id: String,
		user_id: String,
		session_id: String,
		endpoint: String,
		token: String,
		/// Whether this guild has voice commands on. Only a sidecar started
		/// with `--listen` or `--voice-commands` can hear anything at all; this
		/// says whether it may in this guild. Absent means no.
		#[serde(default)]
		listen: bool,
	},
	/// Turn hearing this guild on or off without reconnecting. Off, packets
	/// from other members are dropped before they are decrypted.
	#[serde(rename_all = "camelCase")]
	SetListen { guild_id: String, listen: bool },
	/// Leave, releasing the guild's thread and sockets.
	#[serde(rename_all = "camelCase")]
	Disconnect { guild_id: String },
	/// Play a cached track now on a queue, from `start_ms`. A queue named for
	/// the first time is made, up to `MAX_QUEUES`.
	#[serde(rename_all = "camelCase")]
	Play {
		guild_id: String,
		/// Every queue is a full player of its own, mixed with the others.
		/// The bot names them; `"1"` when left out.
		#[serde(default = "first_queue")]
		queue_id: String,
		/// The cache id, not a path: the sidecar owns the cache layout.
		track_id: String,
		#[serde(default)]
		start_ms: u32,
		/// Fetch the track straight into playback rather than read it from
		/// the cache, unless the cache already holds all of it.
		#[serde(default)]
		stream: bool,
	},
	/// Queue what follows on a queue, so the seam can be prepared before it is
	/// needed. Sending it again replaces the previous choice.
	#[serde(rename_all = "camelCase")]
	SetNext {
		guild_id: String,
		#[serde(default = "first_queue")]
		queue_id: String,
		track_id: String,
		#[serde(default)]
		stream: bool,
	},
	#[serde(rename_all = "camelCase")]
	ClearNext {
		guild_id: String,
		#[serde(default = "first_queue")]
		queue_id: String,
	},
	#[serde(rename_all = "camelCase")]
	Skip {
		guild_id: String,
		#[serde(default = "first_queue")]
		queue_id: String,
	},
	/// Silence one queue's track, or every queue's when `queue_id` is left out.
	#[serde(rename_all = "camelCase")]
	Stop {
		guild_id: String,
		#[serde(default)]
		queue_id: Option<String>,
	},
	/// Hold one queue where it is, or the whole guild when `queue_id` is left
	/// out. A queue paused on its own stays paused through a guild resume.
	#[serde(rename_all = "camelCase")]
	Pause {
		guild_id: String,
		#[serde(default)]
		queue_id: Option<String>,
	},
	#[serde(rename_all = "camelCase")]
	Resume {
		guild_id: String,
		#[serde(default)]
		queue_id: Option<String>,
	},
	#[serde(rename_all = "camelCase")]
	Seek {
		guild_id: String,
		#[serde(default = "first_queue")]
		queue_id: String,
		position_ms: u32,
		/// The track the seek is meant for. When another one is playing (a
		/// crossfade handed over as the seek was sent), it is ignored.
		#[serde(default)]
		track_id: Option<String>,
	},
	/// The overall linear gain, applied on top of every queue's own. 1.0 with
	/// one queue sounding keeps the passthrough path, where no codec runs.
	/// `dragging` while the hand is still on the slider: the level then follows
	/// it closely, instead of gliding there as for a single change.
	#[serde(rename_all = "camelCase")]
	SetVolume {
		guild_id: String,
		gain: f32,
		#[serde(default)]
		dragging: bool,
	},
	/// One queue's own linear gain, under the overall one.
	#[serde(rename_all = "camelCase")]
	SetQueueVolume {
		guild_id: String,
		#[serde(default = "first_queue")]
		queue_id: String,
		gain: f32,
		#[serde(default)]
		dragging: bool,
	},
	/// One queue's playback speed, 0 to 10, pitch kept. 1 passes frames
	/// through untouched; 0 holds the track and sends nothing.
	#[serde(rename_all = "camelCase")]
	SetSpeed {
		guild_id: String,
		#[serde(default = "first_queue")]
		queue_id: String,
		speed: f32,
	},
	/// Fade a queue out and drop it, with what it was playing and had armed.
	/// Nothing is reported finished: the bot asked.
	#[serde(rename_all = "camelCase")]
	RemoveQueue { guild_id: String, queue_id: String },
	/// One queue's seams, or every queue's — and any made later — when
	/// `queue_id` is left out.
	#[serde(rename_all = "camelCase")]
	SetFades {
		guild_id: String,
		#[serde(default)]
		queue_id: Option<String>,
		crossfade_ms: u16,
		skip_fade_ms: u16,
	},
	/// Whether every queue plays its tracks at one loudness, so a quiet song
	/// is not followed by a loud one. Off until told; the track playing moves
	/// to its new level over a second or two.
	#[serde(rename_all = "camelCase")]
	SetNormalize { guild_id: String, normalize: bool },
	/// Say `text` in the call, over the music, lowered meanwhile. Only a
	/// sidecar started with `--speech` speaks; others ignore it.
	#[serde(rename_all = "camelCase")]
	Speak {
		guild_id: String,
		text: String,
		/// `en`, `ja`, `ko`, `zh` (Mandarin) or `yue` (Cantonese); anything
		/// else, or nothing, is English.
		#[serde(default)]
		language: Option<String>,
		/// The member this answers. Their command stops being waited on (the
		/// waiting sound stops) once it starts, or at once if it cannot be said.
		#[serde(default)]
		user_id: Option<String>,
		/// Listen to that member again once it has been said, without waiting
		/// for the name: the start chime, then whatever they say back is an
		/// `Utterance` like any other. Only with `user_id`.
		#[serde(default)]
		listen: bool,
	},
	/// How long voice commands wait, from now on, in every guild and for
	/// commands already being taken down: after the name for a command to
	/// start, the silence that ends one, and the longest one, in ms. Unset or
	/// zero is the default. Ignored by a sidecar without `--voice-commands`.
	#[serde(rename_all = "camelCase")]
	SetTimings {
		#[serde(default)]
		wait_for_speech_ms: Option<u32>,
		#[serde(default)]
		end_silence_ms: Option<u32>,
		#[serde(default)]
		max_capture_ms: Option<u32>,
	},
	/// The bot is done with what a member said, and has nothing to say about
	/// it: stop the waiting sound for them. Harmless if it already stopped.
	#[serde(rename_all = "camelCase")]
	Settle { guild_id: String, user_id: String },
	/// What the bot made of a member's last `Utterance`: whether it found a
	/// command in it. Labels the wake saved with `--wake-clips`, unless the
	/// utterance was not after the name. The bot is done with it, so its audio
	/// can no longer be asked for with `Retranscribe`.
	#[serde(rename_all = "camelCase")]
	Understood { guild_id: String, user_id: String, command: bool },
	/// The language to hear a member in from now on: `en`, `ja`, `ko`, `zh`
	/// (Mandarin) or `yue` (Cantonese), or null to guess. Kept until the process
	/// ends; only Qwen3-ASR can be told per member. Sent with each `Woke`.
	#[serde(rename_all = "camelCase")]
	SetMemberLanguage {
		user_id: String,
		#[serde(default)]
		language: Option<String>,
	},
	/// Keep the wake clips of these members, and nobody else's, from now on:
	/// the ones who said yes with `/privacy`. With `all_except`, keep
	/// everyone's but these: the ones who said no, when clips are on by
	/// default. Replaces the list before. Sent on `Hello` and whenever someone
	/// changes their mind; until then none are kept.
	#[serde(rename_all = "camelCase")]
	SetWakeClipUsers {
		user_ids: Vec<String>,
		#[serde(default)]
		all_except: bool,
	},
	/// Hear only these members from now on: the Amhra users who agreed to the
	/// terms and did not turn voice commands off. Everyone else's audio is
	/// dropped before the spotter, so they are not listened to and no clip of
	/// theirs is kept. Replaces the list before. Sent on `Hello` and whenever
	/// someone agrees or changes their mind; until then nobody is heard.
	#[serde(rename_all = "camelCase")]
	SetVoiceUsers { user_ids: Vec<String> },
	/// The ways out to YouTube for streams from now on, written like
	/// `YOUTUBE_PROXIES`, which it takes the place of; empty is a direct
	/// connection. A stream already running keeps its own. Sent on `Hello` and
	/// whenever the list changes. Holds logins, so it must never be logged.
	#[serde(rename_all = "camelCase")]
	SetProxies { proxies: String },
	/// Report what this member says as they say it, with `Partial` events, until
	/// their command ends. Sent after their `Woke`; only for someone who asked
	/// to see their words.
	#[serde(rename_all = "camelCase")]
	StreamTranscript { guild_id: String, user_id: String },
	/// Hear this member's last `Utterance` again. `language` is what to hear it
	/// in, where the recogniser can be told: `en`, `ja`, `ko`, `zh` or `yue`.
	/// Answered with `Retranscribed`.
	#[serde(rename_all = "camelCase")]
	Retranscribe {
		guild_id: String,
		user_id: String,
		#[serde(default)]
		language: Option<String>,
	},
	/// Have these phrases ready, so saying them never waits on the model:
	/// what is not yet saved is synthesised in the background, once.
	#[serde(rename_all = "camelCase")]
	PrepareSpeech { phrases: Vec<Phrase> },
	/// Ask for one `Sessions` event. Used after the bot restarts, to find out
	/// what this process is still doing.
	ListSessions,
	/// Shut down cleanly.
	Shutdown,
}

/// Something the bot may say, for `PrepareSpeech`.
#[derive(Debug, Clone, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "protocol.d.ts")]
pub struct Phrase {
	pub text: String,
	#[serde(default)]
	pub language: Option<String>,
}

/// What this process reports back.
#[derive(Debug, Clone, Deserialize, Serialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export, export_to = "protocol.d.ts")]
pub enum Event {
	/// The process is up and speaking this protocol version.
	#[serde(rename_all = "camelCase")]
	Hello { version: u32, pid: u32 },
	/// The voice connection is live and audio can flow.
	#[serde(rename_all = "camelCase")]
	Ready { guild_id: String, dave_version: u8 },
	#[serde(rename_all = "camelCase")]
	Started { guild_id: String, queue_id: String, track_id: String },
	#[serde(rename_all = "camelCase")]
	Finished { guild_id: String, queue_id: String, track_id: String },
	/// Playback stalled because the download has not kept up. Not an ending:
	/// the track resumes when bytes arrive, and the other queues play on.
	#[serde(rename_all = "camelCase")]
	Starved { guild_id: String, queue_id: String, track_id: String },
	/// Where a queue's playback is, emitted about once a second, and as a
	/// track starts.
	#[serde(rename_all = "camelCase")]
	Position {
		guild_id: String,
		queue_id: String,
		track_id: String,
		position_ms: u32,
		/// How far the track has been fetched; null once all of it is there.
		fetched_ms: Option<u32>,
	},
	/// None of the guild's queues has anything left to play.
	#[serde(rename_all = "camelCase")]
	Idle { guild_id: String },
	/// The voice connection dropped and is being re-established.
	#[serde(rename_all = "camelCase")]
	Reconnecting { guild_id: String, reason: String },
	/// The voice connection ended and will not return on its own.
	#[serde(rename_all = "camelCase")]
	Disconnected { guild_id: String, reason: String },
	#[serde(rename_all = "camelCase")]
	Error { guild_id: Option<String>, message: String },
	/// Answer to `ListSessions`.
	#[serde(rename_all = "camelCase")]
	Sessions { guilds: Vec<SessionState> },
	/// Someone said the wake word. Only sent by a sidecar started with
	/// `--voice-commands`; an `Utterance` or a `NothingHeard` from the same
	/// person follows.
	#[serde(rename_all = "camelCase")]
	Woke { guild_id: String, user_id: String },
	/// What they said after the wake word has ended and is being transcribed.
	/// An `Utterance` or a `NothingHeard` follows. Not sent for speech the
	/// recogniser was too far behind to take.
	#[serde(rename_all = "camelCase")]
	Captured { guild_id: String, user_id: String },
	/// What they have said so far of a command they are still saying. Only
	/// after `StreamTranscript`, and may be wrong: only the `Utterance` counts.
	#[serde(rename_all = "camelCase")]
	Partial { guild_id: String, user_id: String, text: String },
	/// The answer to `Retranscribe`. No text if their audio is gone, or nothing
	/// could be made of it this time.
	#[serde(rename_all = "camelCase")]
	Retranscribed { guild_id: String, user_id: String, text: Option<String>, lang: Option<String> },
	/// The wake came to nothing: no speech followed it, or none that could be
	/// made out. Also sent for a `Speak` that was to listen to its member
	/// again and could not be said: nothing will be listened for.
	#[serde(rename_all = "camelCase")]
	NothingHeard { guild_id: String, user_id: String },
	/// Someone said the wake word and then something, transcribed. Only sent
	/// by a sidecar started with `--voice-commands`, and only for speech that
	/// followed the wake word: nothing else anyone says is transcribed.
	///
	/// The text is what was heard, not an instruction — it often still starts
	/// with the tail of the name, and deciding what it asks for is the bot's
	/// job.
	#[serde(rename_all = "camelCase")]
	Utterance {
		guild_id: String,
		user_id: String,
		text: String,
		/// The language the recogniser detected: `en`, `ja`, `ko`, `zh` or
		/// `yue`, or null when it could not tell.
		lang: Option<String>,
		/// Which phrase from the keywords file woke it, e.g. `M HARA`.
		wake_keyword: String,
		/// From the end of their speech to the text being ready, including the
		/// half second of silence that marks a command as finished.
		latency_ms: u32,
	},
}

/// One guild's state, for a bot that has just restarted and lost its own.
#[derive(Debug, Clone, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "protocol.d.ts")]
pub struct SessionState {
	pub guild_id: String,
	pub channel_id: String,
	/// Whether the whole guild is paused.
	pub paused: bool,
	/// The overall gain.
	pub gain: f32,
	pub queues: Vec<QueueState>,
}

/// One queue's state, within a `SessionState`.
#[derive(Debug, Clone, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "protocol.d.ts")]
pub struct QueueState {
	pub queue_id: String,
	pub track_id: Option<String>,
	pub position_ms: u32,
	/// Whether this queue is paused on its own.
	pub paused: bool,
	/// The queue's own gain.
	pub gain: f32,
	/// The queue's playback speed.
	pub speed: f32,
}

/// The queue a command means when it does not say.
fn first_queue() -> String {
	"1".to_owned()
}

/// Bumped when a change would break an older bot talking to a newer sidecar.
pub const PROTOCOL_VERSION: u32 = 5;

impl Command {
	/// The guild a command applies to, when it applies to one.
	pub fn guild_id(&self) -> Option<&str> {
		match self {
			Self::Connect { guild_id, .. }
			| Self::Disconnect { guild_id }
			| Self::Play { guild_id, .. }
			| Self::SetNext { guild_id, .. }
			| Self::ClearNext { guild_id, .. }
			| Self::Skip { guild_id, .. }
			| Self::Stop { guild_id, .. }
			| Self::Pause { guild_id, .. }
			| Self::Resume { guild_id, .. }
			| Self::Seek { guild_id, .. }
			| Self::SetVolume { guild_id, .. }
			| Self::SetQueueVolume { guild_id, .. }
			| Self::SetSpeed { guild_id, .. }
			| Self::RemoveQueue { guild_id, .. }
			| Self::SetFades { guild_id, .. }
			| Self::SetNormalize { guild_id, .. }
			| Self::SetListen { guild_id, .. }
			| Self::Speak { guild_id, .. }
			| Self::Settle { guild_id, .. }
			| Self::Understood { guild_id, .. }
			| Self::StreamTranscript { guild_id, .. }
			| Self::Retranscribe { guild_id, .. } => Some(guild_id),
			Self::SetTimings { .. } | Self::SetMemberLanguage { .. } | Self::SetWakeClipUsers { .. } | Self::SetVoiceUsers { .. } | Self::SetProxies { .. } | Self::PrepareSpeech { .. } | Self::ListSessions | Self::Shutdown => None,
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn timings_left_out_are_the_defaults() {
		let command: Command = serde_json::from_str(r#"{"type":"setTimings","endSilenceMs":1200}"#).unwrap();
		let Command::SetTimings { wait_for_speech_ms, end_silence_ms, max_capture_ms } = command else {
			panic!("parsed as {command:?}")
		};
		assert_eq!((wait_for_speech_ms, end_silence_ms, max_capture_ms), (None, Some(1200), None));
	}

	#[test]
	fn commands_round_trip_as_tagged_json() {
		let json = r#"{"type":"play","guildId":"1","trackId":"dQw4w9WgXcQ","startMs":5000}"#;
		let command: Command = serde_json::from_str(json).unwrap();
		let Command::Play { guild_id, track_id, start_ms, .. } = &command else {
			panic!("wrong variant: {command:?}");
		};
		assert_eq!(guild_id, "1");
		assert_eq!(track_id, "dQw4w9WgXcQ");
		assert_eq!(*start_ms, 5000);

		// And back out in the shape TypeScript expects.
		let encoded = serde_json::to_string(&command).unwrap();
		assert!(encoded.contains("\"type\":\"play\""));
		assert!(encoded.contains("\"guildId\""), "fields must be camelCase: {encoded}");
	}

	#[test]
	fn optional_fields_may_be_omitted() {
		// A play without a start position is the common case and must not
		// require the caller to send a zero.
		let command: Command =
			serde_json::from_str(r#"{"type":"play","guildId":"1","trackId":"x"}"#).unwrap();
		assert!(matches!(command, Command::Play { start_ms: 0, stream: false, .. }));
	}

	#[test]
	fn streaming_is_asked_for_per_track() {
		let command: Command = serde_json::from_str(
			r#"{"type":"setNext","guildId":"1","trackId":"x","stream":true}"#,
		)
		.unwrap();
		assert!(matches!(command, Command::SetNext { stream: true, .. }));
	}

	#[test]
	fn a_connect_without_listen_does_not_listen() {
		// An older bot never sends the field, and must not have its guilds
		// heard because a newer sidecar was started with voice commands.
		let command: Command = serde_json::from_str(
			r#"{"type":"connect","guildId":"1","channelId":"2","userId":"3","sessionId":"s","endpoint":"e","token":"t"}"#,
		)
		.unwrap();
		assert!(matches!(command, Command::Connect { listen: false, .. }));
	}

	#[test]
	fn events_serialise_with_their_tag() {
		let event = Event::Started {
			guild_id: "1".to_owned(),
			queue_id: "2".to_owned(),
			track_id: "dQw4w9WgXcQ".to_owned(),
		};
		let encoded = serde_json::to_string(&event).unwrap();
		assert!(encoded.contains("\"type\":\"started\""));
		assert!(encoded.contains("\"queueId\":\"2\""));
		assert!(encoded.contains("\"trackId\":\"dQw4w9WgXcQ\""));
	}

	#[test]
	fn a_queue_command_without_a_queue_means_the_first() {
		// An older bot names no queue, and had only the one.
		for json in [
			r#"{"type":"play","guildId":"1","trackId":"x"}"#,
			r#"{"type":"setNext","guildId":"1","trackId":"x"}"#,
			r#"{"type":"skip","guildId":"1"}"#,
			r#"{"type":"seek","guildId":"1","positionMs":5}"#,
			r#"{"type":"setQueueVolume","guildId":"1","gain":0.5}"#,
			r#"{"type":"setSpeed","guildId":"1","speed":1.5}"#,
		] {
			let command: Command = serde_json::from_str(json).unwrap();
			let queue = match &command {
				Command::Play { queue_id, .. }
				| Command::SetNext { queue_id, .. }
				| Command::Skip { queue_id, .. }
				| Command::Seek { queue_id, .. }
				| Command::SetQueueVolume { queue_id, .. }
				| Command::SetSpeed { queue_id, .. } => queue_id,
				other => panic!("wrong variant: {other:?}"),
			};
			assert_eq!(queue, "1", "{json}");
		}
		let command: Command =
			serde_json::from_str(r#"{"type":"play","guildId":"1","queueId":"3","trackId":"x"}"#).unwrap();
		assert!(matches!(command, Command::Play { queue_id, .. } if queue_id == "3"));
	}

	#[test]
	fn stop_pause_and_resume_without_a_queue_mean_the_whole_guild() {
		let command: Command = serde_json::from_str(r#"{"type":"stop","guildId":"1"}"#).unwrap();
		assert!(matches!(command, Command::Stop { queue_id: None, .. }));
		let command: Command = serde_json::from_str(r#"{"type":"pause","guildId":"1","queueId":"2"}"#).unwrap();
		assert!(matches!(command, Command::Pause { queue_id: Some(queue), .. } if queue == "2"));
		let command: Command =
			serde_json::from_str(r#"{"type":"setFades","guildId":"1","crossfadeMs":0,"skipFadeMs":40}"#).unwrap();
		assert!(matches!(command, Command::SetFades { queue_id: None, .. }));
	}

	#[test]
	fn an_utterance_carries_its_language_or_null() {
		let event = Event::Utterance {
			guild_id: "1".to_owned(),
			user_id: "2".to_owned(),
			text: "skip this song.".to_owned(),
			lang: None,
			wake_keyword: "AMHRA".to_owned(),
			latency_ms: 640,
		};
		let encoded = serde_json::to_string(&event).unwrap();
		assert!(encoded.contains("\"type\":\"utterance\""));
		assert!(encoded.contains("\"wakeKeyword\":\"AMHRA\""));
		assert!(encoded.contains("\"lang\":null"), "{encoded}");
	}

	#[test]
	fn a_speak_answers_nobody_and_listens_for_nothing_unless_told() {
		let command: Command = serde_json::from_str(r#"{"type":"speak","guildId":"g","text":"Skipping."}"#).unwrap();
		assert!(matches!(command, Command::Speak { user_id: None, listen: false, .. }));
		let command: Command = serde_json::from_str(
			r#"{"type":"speak","guildId":"g","text":"Two songs.","userId":"5","listen":true}"#,
		)
		.unwrap();
		let Command::Speak { user_id, listen, .. } = command else { panic!("wrong variant") };
		assert_eq!((user_id.as_deref(), listen), (Some("5"), true));
	}

	#[test]
	fn unknown_commands_are_rejected_rather_than_guessed() {
		assert!(serde_json::from_str::<Command>(r#"{"type":"explode","guildId":"1"}"#).is_err());
		assert!(serde_json::from_str::<Command>(r#"{"guildId":"1"}"#).is_err());
	}

	#[test]
	fn every_guild_command_reports_its_guild() {
		let commands = [
			r#"{"type":"disconnect","guildId":"g"}"#,
			r#"{"type":"skip","guildId":"g"}"#,
			r#"{"type":"pause","guildId":"g"}"#,
			r#"{"type":"seek","guildId":"g","positionMs":1}"#,
			r#"{"type":"setVolume","guildId":"g","gain":0.5}"#,
			r#"{"type":"setFades","guildId":"g","crossfadeMs":0,"skipFadeMs":40}"#,
			r#"{"type":"setNormalize","guildId":"g","normalize":true}"#,
			r#"{"type":"setQueueVolume","guildId":"g","queueId":"2","gain":0.5}"#,
			r#"{"type":"removeQueue","guildId":"g","queueId":"2"}"#,
			r#"{"type":"setSpeed","guildId":"g","queueId":"2","speed":0}"#,
			r#"{"type":"stop","guildId":"g","queueId":"2"}"#,
			r#"{"type":"setListen","guildId":"g","listen":true}"#,
			r#"{"type":"speak","guildId":"g","text":"Skipping."}"#,
			r#"{"type":"settle","guildId":"g","userId":"2"}"#,
		];
		for json in commands {
			let command: Command = serde_json::from_str(json).unwrap();
			assert_eq!(command.guild_id(), Some("g"), "{json}");
		}
		let global: Command = serde_json::from_str(r#"{"type":"listSessions"}"#).unwrap();
		assert_eq!(global.guild_id(), None);
	}
}
