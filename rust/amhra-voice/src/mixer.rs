//! Several queues at once, each at its own level, under one master level.
//!
//! Every queue is a [`Player`](crate::player::Player) of its own, with its
//! seams, crossfades and seeking; the mixer never reads a track itself. Each
//! tick it is handed the frame of every queue that has one, by queue id, and
//! sums them. Every queue has its own gain, and the master scales the sum.
//!
//! The rule from `dsp` still holds: with one queue sounding and it at unity,
//! the frame goes out byte-for-byte and no codec exists. The moment a second
//! queue sounds, every frame is decoded, summed as PCM and encoded once. That
//! is the unavoidable price of two signals sharing one stream, and it is paid
//! only while they do.
//!
//! No gain is ever applied as a step. A volume change glides to the new level
//! over [`VOLUME_GLIDE_MS`], so turning a song down or up sounds like a hand
//! on a fader rather than a jump; one that is being dragged follows the hand
//! more closely, over [`DRAG_GLIDE_MS`]. A queue joining or leaving is quicker: it
//! slides across one frame, which is enough to keep it from clicking. A queue
//! that drops out while others play comes back in that way, and one being
//! removed is faded to silence over its last frame.
//!
//! The sum saturates rather than limits. Two loud songs at full gain will clip,
//! and turning one of them down is the fix; a limiter would be quietly changing
//! the levels the listener asked for.

use amhra_audio::opus::{CHANNELS, SAMPLE_RATE};
use amhra_audio::packet_info;

use crate::dsp::{DspError, MAX_SAMPLES, UNITY_EPSILON, encoder};

/// Queues one guild may play at once.
///
/// Each costs a decode per frame on the guild's audio thread while others are
/// sounding, which is cheap, but the cap is what stops a stuck bot from piling
/// up hundreds of them.
pub const MAX_QUEUES: usize = 9;

/// How long a volume change takes to reach its new level.
///
/// Long enough to be heard as a smooth move, short enough that the volume
/// still feels like it answers at once. A change that arrives mid-glide starts
/// a fresh glide from wherever the level has got to.
pub const VOLUME_GLIDE_MS: u32 = 300;

/// The same for a volume that is being dragged: it changes again and again, so
/// each glide only has to reach to the next change. Long enough to join them
/// into one smooth move, short enough that the sound stays under the hand.
pub const DRAG_GLIDE_MS: u32 = 100;

/// Frames of a passed-through queue kept to warm the codecs on, for when the
/// mix leaves the free path. A decoder and an encoder that start cold come out
/// well under the true level for their first few frames, which is heard as a
/// dip at the very moment the volume starts to move.
const WARM_FRAMES: usize = 4;

/// One Opus packet and the RTP time it covers.
#[derive(Debug, Clone, Copy)]
pub struct Frame<'a> {
	pub bytes: &'a [u8],
	pub samples: u32,
	/// A gain that belongs to the audio rather than to the listener's volume:
	/// what brings this track to the common loudness. It changes with the
	/// track, so it is followed as given instead of gliding like a volume.
	pub level: f32,
}

/// A queue's place in the mix: its level, and the decoder its frames need
/// once they are summed with another's.
struct Source {
	id: String,
	gain: f32,
	/// Effective gain (own × master) the last mixed frame ended at. Starts at
	/// unity, because a queue that starts alone is passed through untouched.
	applied: f32,
	/// The [`Frame::level`] the last mixed frame ended at, on top of `applied`.
	applied_level: f32,
	/// The level change in progress, if any.
	glide: Option<Glide>,
	/// The next change is a join or a leave rather than a volume change, so it
	/// takes one frame instead of a full glide.
	snap: bool,
	/// Waiting on its download this tick: a gap in the song, not an end, so
	/// a glide it is in carries on afterwards.
	stalled: bool,
	/// Built on the first mixed frame. Opus decoding carries state from packet
	/// to packet, so each queue needs its own.
	decoder: Option<opus::Decoder>,
}

impl std::fmt::Debug for Source {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("Source").field("id", &self.id).field("gain", &self.gain).finish_non_exhaustive()
	}
}

impl Source {
	fn new(id: &str) -> Self {
		// Not heard yet, so its first level is a join, not a change.
		Self { id: id.to_owned(), gain: 1.0, applied: 1.0, applied_level: 1.0, glide: None, snap: true, stalled: false, decoder: None }
	}

	/// The gain this frame should end at, moving towards `target` by one
	/// frame of `frame_ms`. A change that starts now takes `glide_ms`.
	///
	/// Only a source that was heard on the frame before glides. One that is
	/// joining, or was silent, takes its level within this frame.
	fn step(&mut self, target: f32, frame_ms: u32, glide_ms: u32) -> f32 {
		if std::mem::take(&mut self.snap) {
			self.glide = None;
			return target;
		}
		if self.glide.is_none_or(|glide| glide.to != target) {
			if self.applied == target {
				self.glide = None;
				return target;
			}
			self.glide = Some(Glide { from: self.applied, to: target, done_ms: 0, over_ms: glide_ms });
		}
		let glide = self.glide.as_mut().expect("set above");
		glide.done_ms += frame_ms;
		if glide.done_ms >= glide.over_ms {
			self.glide = None;
			return target;
		}
		let progress = glide.done_ms as f32 / glide.over_ms as f32;
		glide.from + (glide.to - glide.from) * progress
	}
}

/// A level change spread over `over_ms`.
#[derive(Debug, Clone, Copy)]
struct Glide {
	from: f32,
	to: f32,
	done_ms: u32,
	over_ms: u32,
}

pub struct Mixer {
	master: f32,
	/// How long the glide to a level set now takes.
	glide_ms: u32,
	sources: Vec<Source>,
	encoder: Option<opus::Encoder>,
	/// One source's decoded frame.
	pcm: Vec<i16>,
	/// The running sum, in float so sources can add past full scale before the
	/// one clamp at the end.
	sum: Vec<f32>,
	out: Vec<u8>,
	/// Queues whose frame could not be decoded, with why, since the last
	/// `drain_failures`.
	failures: Vec<(String, String)>,
	/// The last few packets passed through untouched, oldest first, and whose
	/// they were.
	recent: std::collections::VecDeque<Vec<u8>>,
	recent_id: String,
}

impl std::fmt::Debug for Mixer {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("Mixer")
			.field("master", &self.master)
			.field("sources", &self.sources)
			.finish_non_exhaustive()
	}
}

impl Default for Mixer {
	fn default() -> Self {
		Self::new()
	}
}

impl Mixer {
	pub fn new() -> Self {
		Self {
			master: 1.0,
			glide_ms: VOLUME_GLIDE_MS,
			sources: Vec::new(),
			encoder: None,
			pcm: vec![0; MAX_SAMPLES],
			sum: vec![0.0; MAX_SAMPLES],
			out: vec![0; 4000],
			failures: Vec::new(),
			recent: std::collections::VecDeque::with_capacity(WARM_FRAMES),
			recent_id: String::new(),
		}
	}

	pub fn master(&self) -> f32 {
		self.master
	}

	/// The overall level, applied on top of every queue's own.
	pub fn set_master(&mut self, gain: f32) {
		self.master = gain.max(0.0);
	}

	/// Whether the levels set from now on come from a hand that is still
	/// dragging, and so are followed closely ([`DRAG_GLIDE_MS`]).
	pub fn set_dragging(&mut self, dragging: bool) {
		self.glide_ms = if dragging { DRAG_GLIDE_MS } else { VOLUME_GLIDE_MS };
	}

	/// A queue's own level, under the master. Unity for one never set.
	pub fn gain(&self, id: &str) -> f32 {
		self.sources.iter().find(|source| source.id == id).map_or(1.0, |source| source.gain)
	}

	pub fn set_gain(&mut self, id: &str, gain: f32) {
		self.source_mut(id).gain = gain.max(0.0);
	}

	/// Silence a queue over its next frame rather than a whole glide: for one
	/// that is about to be removed, so it is gone before it is dropped.
	pub fn fade_out(&mut self, id: &str) {
		let source = self.source_mut(id);
		source.gain = 0.0;
		source.snap = true;
	}

	/// Queue `id` has nothing to send this tick only because its download is
	/// behind. Called before [`Self::mix`]; a glide it is in is kept through
	/// the gap instead of being dropped as for a pause or a stop.
	pub fn stall(&mut self, id: &str) {
		if let Some(source) = self.sources.iter_mut().find(|source| source.id == id) {
			source.stalled = true;
		}
	}

	/// A new track is starting on queue `id`: what it passed through before
	/// belongs to the old song, so it must not warm the codecs for the new one.
	pub fn forget_recent(&mut self, id: &str) {
		if self.recent_id == id {
			self.recent.clear();
		}
	}

	/// Forget a queue: its level and its decoder.
	pub fn remove(&mut self, id: &str) {
		self.sources.retain(|source| source.id != id);
		if self.recent_id == id {
			self.recent.clear();
		}
	}

	/// Whether a frame from `id` at `level`, sounding alone, would go out
	/// untouched.
	pub fn is_passthrough(&self, id: &str, level: f32) -> bool {
		let Some(source) = self.sources.iter().find(|source| source.id == id) else {
			return is_unity(self.master * level);
		};
		is_unity(source.gain * self.master * level) && is_unity(source.applied * source.applied_level)
	}

	/// Queues whose frame could not be decoded since the last call, with why.
	/// Their frames were left out of the mix.
	pub fn drain_failures(&mut self) -> Vec<(String, String)> {
		std::mem::take(&mut self.failures)
	}

	/// Produce this tick's packet from the frame of every queue that has one,
	/// in order: the first decides the frame's length.
	///
	/// `None` means there is nothing to send.
	pub fn mix<'a>(&'a mut self, frames: &[(&str, Frame<'a>)]) -> Result<Option<Frame<'a>>, DspError> {
		if let [(id, frame)] = frames
			&& self.is_passthrough(id, frame.level)
		{
			// Back on the free path: the codec state is dead weight, and
			// holding it would cost every idle guild ~50KB per queue. The
			// others are silent, so they fade in when they next sound.
			self.source_mut(id);
			let master = self.master;
			for source in &mut self.sources {
				source.stalled = false;
				source.decoder = None;
				source.glide = None;
				// The one passed through is being heard at unity, so a change
				// to it glides; the rest are silent and join when they return.
				source.snap = source.id != *id;
				if source.id == *id {
					source.applied = source.gain * master;
					source.applied_level = frame.level;
				} else {
					source.applied = 0.0;
				}
			}
			self.encoder = None;
			self.remember(id, frame.bytes);
			return Ok(Some(*frame));
		}
		if frames.is_empty() {
			// Nothing is heard, so nothing is mid-glide: a level set now is
			// simply where the next sound starts. A queue only stalled on its
			// download is still mid-song, so its glide waits for it.
			for source in &mut self.sources {
				if std::mem::take(&mut source.stalled) {
					continue;
				}
				source.glide = None;
				source.snap = true;
			}
			// What was heard before the silence is not what comes after it:
			// warming up on it would put the old song into the new one.
			self.recent.clear();
			return Ok(None);
		}

		// Every queue sounding gets a place, so it carries its ramp from here.
		for (id, _) in frames {
			self.source_mut(id);
		}
		if self.encoder.is_none() {
			let heard = frames.iter().any(|(id, _)| *id == self.recent_id);
			self.warm_up(heard)?;
		}
		let Self { master, glide_ms, sources, pcm, sum, failures, .. } = self;
		// Interleaved samples in this frame. Set by the first queue to produce
		// audio, so the RTP clock advances by what that queue says.
		let mut filled = 0;

		for source in sources.iter_mut() {
			source.stalled = false;
			let Some((_, frame)) = frames.iter().find(|(id, _)| *id == source.id) else {
				// Absent from this frame, so it fades back in rather than
				// cutting in when it returns.
				source.applied = 0.0;
				source.glide = None;
				source.snap = true;
				continue;
			};
			let decoder = match &mut source.decoder {
				Some(decoder) => decoder,
				None => source.decoder.insert(stereo_decoder()?),
			};
			let decoded = match decoder.decode(frame.bytes, pcm, false) {
				Ok(samples) => samples * CHANNELS as usize,
				// One undecodable queue must not take the whole mix down with
				// it: its frame is left out, and the worker is told.
				Err(error) => {
					failures.push((source.id.clone(), error.to_string()));
					continue;
				}
			};
			if filled == 0 {
				filled = decoded;
				sum[..filled].fill(0.0);
			}
			// A queue whose frames are longer than the first's loses the
			// overhang. YouTube's Opus is 20ms throughout, so in practice this
			// never bites.
			let span = decoded.min(filled);
			let frame_ms = (span / CHANNELS as usize * 1000 / SAMPLE_RATE as usize) as u32;
			let next = source.step(source.gain * *master, frame_ms, *glide_ms);
			let from = source.applied * source.applied_level;
			accumulate(&mut sum[..span], &pcm[..span], from, next * frame.level);
			source.applied = next;
			source.applied_level = frame.level;
		}

		if filled == 0 {
			return Ok(None);
		}

		for (sample, mixed) in pcm[..filled].iter_mut().zip(&sum[..filled]) {
			// Saturating rather than wrapping: a wrap turns a loud passage into
			// white noise.
			*sample = mixed.clamp(i16::MIN as f32, i16::MAX as f32) as i16;
		}
		let encoder = match &mut self.encoder {
			Some(encoder) => encoder,
			None => self.encoder.insert(encoder()?),
		};
		let written = encoder.encode(&self.pcm[..filled], &mut self.out)?;
		let bytes = &self.out[..written];
		let samples = packet_info(bytes).map_or((filled / CHANNELS as usize) as u32, |info| {
			info.samples()
		});
		// The level is in the audio now.
		Ok(Some(Frame { bytes, samples, level: 1.0 }))
	}

	/// Keep a copy of a packet passed through, for [`Self::warm_up`].
	fn remember(&mut self, id: &str, packet: &[u8]) {
		if self.recent_id != id {
			self.recent.clear();
			self.recent_id.clear();
			self.recent_id.push_str(id);
		}
		let mut slot = if self.recent.len() >= WARM_FRAMES {
			self.recent.pop_front().unwrap_or_default()
		} else {
			Vec::new()
		};
		slot.clear();
		slot.extend_from_slice(packet);
		self.recent.push_back(slot);
	}

	/// Build the encoder, and the decoder of the queue that was just passed
	/// through, already run over what the listener last heard, so the first
	/// mixed frame comes out at the level it should.
	///
	/// What this encodes is thrown away: the listener has that audio already.
	/// Only when `heard`, that queue sounding in this frame, is it a
	/// continuation; otherwise the codecs start fresh.
	fn warm_up(&mut self, heard: bool) -> Result<(), DspError> {
		let mut encoder = encoder()?;
		let recent = std::mem::take(&mut self.recent);
		let id = std::mem::take(&mut self.recent_id);
		if heard
			&& let Some(index) = self.sources.iter().position(|source| source.id == id)
			&& self.sources[index].decoder.is_none()
		{
			let mut decoder = stereo_decoder()?;
			for packet in &recent {
				// A packet that will not decode is only a worse warm-up.
				if let Ok(samples) = decoder.decode(packet, &mut self.pcm, false) {
					let _ = encoder.encode(&self.pcm[..samples * CHANNELS as usize], &mut self.out);
				}
			}
			self.sources[index].decoder = Some(decoder);
		}
		self.encoder = Some(encoder);
		Ok(())
	}

	fn source_mut(&mut self, id: &str) -> &mut Source {
		let index = match self.sources.iter().position(|source| source.id == id) {
			Some(index) => index,
			None => {
				self.sources.push(Source::new(id));
				self.sources.len() - 1
			}
		};
		&mut self.sources[index]
	}
}

fn is_unity(gain: f32) -> bool {
	(gain - 1.0).abs() < UNITY_EPSILON
}

fn stereo_decoder() -> Result<opus::Decoder, DspError> {
	Ok(opus::Decoder::new(SAMPLE_RATE, opus::Channels::Stereo)?)
}

/// Add a block of PCM into the sum, sliding its gain from `from` to `to`.
///
/// The constant-gain case is split out for the same reason as in `dsp`: it is
/// all but one frame of any level, and without the per-sample interpolation the
/// loop vectorises.
fn accumulate(sum: &mut [f32], pcm: &[i16], from: f32, to: f32) {
	if from == to {
		for (total, sample) in sum.iter_mut().zip(pcm) {
			*total += *sample as f32 * from;
		}
		return;
	}
	let step = (to - from) / sum.len().max(1) as f32;
	for (index, (total, sample)) in sum.iter_mut().zip(pcm).enumerate() {
		*total += *sample as f32 * (from + step * index as f32);
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::test_support::tone_packet;

	/// Peak of each frame of a stream, decoded the way a listener would: one
	/// decoder carried across every packet.
	struct Listener(opus::Decoder, Vec<i16>);

	impl Listener {
		fn new() -> Self {
			Self(stereo_decoder().unwrap(), vec![0; MAX_SAMPLES])
		}

		fn peak(&mut self, packet: &[u8]) -> i32 {
			let samples = self.0.decode(packet, &mut self.1, false).unwrap();
			self.1[..samples * CHANNELS as usize].iter().map(|s| (*s as i32).abs()).max().unwrap_or(0)
		}
	}

	fn frame(bytes: &[u8]) -> Frame<'_> {
		Frame { bytes, samples: 960, level: 1.0 }
	}

	/// Run `ticks` frames of the given queues through the mixer and return the
	/// peak of the last, once the encoder has settled.
	fn settled_peak(mixer: &mut Mixer, queues: &[(&str, &[u8])], ticks: usize) -> i32 {
		let mut listener = Listener::new();
		let mut peak = 0;
		for _ in 0..ticks {
			let frames: Vec<_> = queues.iter().map(|(id, bytes)| (*id, frame(bytes))).collect();
			let out = mixer.mix(&frames).unwrap();
			peak = listener.peak(out.expect("a frame").bytes);
		}
		peak
	}

	#[test]
	fn alone_at_unity_is_byte_for_byte_passthrough() {
		let packet = tone_packet(8_000);
		let mut mixer = Mixer::new();
		let out = mixer.mix(&[("1", frame(&packet))]).unwrap().unwrap();
		assert_eq!(out.bytes, packet.as_slice(), "nothing to mix must not re-encode");
		assert!(mixer.encoder.is_none(), "passthrough must not construct a codec");
	}

	#[test]
	fn any_queue_alone_is_passed_through() {
		// No queue is special: the second alone is as free as the first.
		let packet = tone_packet(8_000);
		let mut mixer = Mixer::new();
		assert_eq!(mixer.mix(&[("2", frame(&packet))]).unwrap().unwrap().bytes, packet.as_slice());
	}

	#[test]
	fn nothing_sounding_sends_nothing() {
		assert!(Mixer::new().mix(&[]).unwrap().is_none());
	}

	#[test]
	fn own_and_master_gains_multiply() {
		// Half of double is unity, so this is still the free path.
		let packet = tone_packet(8_000);
		let mut mixer = Mixer::new();
		mixer.set_gain("1", 0.5);
		mixer.set_master(2.0);
		assert!(mixer.is_passthrough("1", 1.0));
		assert_eq!(mixer.mix(&[("1", frame(&packet))]).unwrap().unwrap().bytes, packet.as_slice());
	}

	#[test]
	fn the_master_turns_a_queue_down() {
		let packet = tone_packet(16_000);
		let loud = settled_peak(&mut Mixer::new(), &[("1", &packet)], 10);
		let mut quiet = Mixer::new();
		quiet.set_master(0.3);
		let quiet = settled_peak(&mut quiet, &[("1", &packet)], 10);
		assert!(quiet < loud / 2, "0.3 master ({quiet}) should be well under unity ({loud})");
	}

	#[test]
	fn two_queues_sum_louder_than_one() {
		let tone = tone_packet(6_000);
		let alone = settled_peak(&mut Mixer::new(), &[("1", &tone)], 1);
		let together = settled_peak(&mut Mixer::new(), &[("1", &tone), ("2", &tone)], 10);
		// The same tone twice, in phase, is close to twice the amplitude.
		assert!(
			together as f32 > alone as f32 * 1.5,
			"mixed ({together}) should be well above one queue ({alone})"
		);
	}

	#[test]
	fn each_queue_follows_its_own_gain() {
		let tone = tone_packet(16_000);
		let mut mixer = Mixer::new();
		let loud = settled_peak(&mut mixer, &[("1", &tone), ("2", &tone)], 10);
		mixer.set_gain("2", 0.0);
		assert_eq!(mixer.gain("2"), 0.0);
		let one = settled_peak(&mut mixer, &[("1", &tone), ("2", &tone)], 10);
		assert!(one < loud * 3 / 4, "with one muted ({one}) it should drop from both ({loud})");
		assert!(one > 8_000, "and the other should still be heard, got {one}");
	}

	#[test]
	fn a_queue_that_stops_mixing_returns_to_passthrough() {
		let tone = tone_packet(8_000);
		let mut mixer = Mixer::new();
		mixer.mix(&[("1", frame(&tone)), ("2", frame(&tone))]).unwrap();
		assert!(mixer.encoder.is_some());

		// "2" goes quiet: "1" alone at unity is its own bytes again.
		let after = mixer.mix(&[("1", frame(&tone))]).unwrap().unwrap();
		assert_eq!(after.bytes, tone.as_slice());
		assert!(mixer.encoder.is_none(), "the codec is released once nothing mixes");
	}

	#[test]
	fn a_queue_returning_while_another_plays_fades_back_in() {
		let tone = tone_packet(8_000);
		let mut mixer = Mixer::new();
		mixer.mix(&[("1", frame(&tone)), ("2", frame(&tone))]).unwrap();
		// "2" sits out a mixed frame...
		mixer.mix(&[("1", frame(&tone)), ("3", frame(&tone))]).unwrap();
		// ...so it comes back from silence, not at full level.
		let source = mixer.sources.iter().find(|source| source.id == "2").unwrap();
		assert_eq!(source.applied, 0.0);
		assert!(!mixer.is_passthrough("2", 1.0));
	}

	#[test]
	fn an_undecodable_frame_is_left_out_and_reported() {
		let tone = tone_packet(8_000);
		let garbage = [0xff_u8; 3];
		let mut mixer = Mixer::new();
		let out = mixer.mix(&[("1", frame(&tone)), ("2", frame(&garbage))]).unwrap();
		assert!(out.is_some(), "the good queue still plays");
		let failures = mixer.drain_failures();
		assert_eq!(failures.len(), 1);
		assert_eq!(failures[0].0, "2");
	}

	#[test]
	fn removing_a_queue_forgets_its_level() {
		let mut mixer = Mixer::new();
		mixer.set_gain("2", 0.3);
		mixer.remove("2");
		assert_eq!(mixer.gain("2"), 1.0);
	}

	#[test]
	fn accumulate_adds_exactly() {
		let mut sum = vec![100.0f32; 4];
		accumulate(&mut sum, &[1000, -1000, 1000, -1000], 0.5, 0.5);
		assert_eq!(sum, vec![600.0, -400.0, 600.0, -400.0]);

		// A ramp starts at its first gain and rises without overshooting.
		let mut sum = vec![0.0f32; 4];
		accumulate(&mut sum, &[1000; 4], 0.0, 1.0);
		assert_eq!(sum[0], 0.0);
		assert!(sum.windows(2).all(|pair| pair[1] > pair[0]));
		assert!(sum.iter().all(|total| *total <= 1000.0));
	}

	/// Root-mean-square level of each packet as a listener decodes them.
	fn levels(packets: &[Vec<u8>]) -> Vec<f64> {
		let mut decoder = stereo_decoder().unwrap();
		let mut pcm = vec![0i16; MAX_SAMPLES];
		packets
			.iter()
			.map(|packet| {
				let samples = decoder.decode(packet, &mut pcm, false).unwrap() * CHANNELS as usize;
				(pcm[..samples].iter().map(|s| (*s as f64).powi(2)).sum::<f64>() / samples as f64).sqrt()
			})
			.collect()
	}

	#[test]
	fn a_volume_change_glides_instead_of_jumping() {
		let tone = crate::test_support::tone_stream(60, 16_000);
		let mut mixer = Mixer::new();
		let mut sent = Vec::new();
		for (index, packet) in tone.iter().enumerate() {
			if index == 20 {
				mixer.set_master(0.25);
			}
			sent.push(mixer.mix(&[("1", frame(packet))]).unwrap().unwrap().bytes.to_vec());
		}
		let level = levels(&sent);
		let source = level[19];
		let glide_frames = (VOLUME_GLIDE_MS / 20) as usize;

		// The first frame of the change is still close to where it was: no
		// jump, and no dip from codecs starting cold. It measures about 0.89;
		// a cold start gives about 0.52, so 0.75 tells the two apart with room
		// for codec differences between machines.
		assert!(level[20] > source * 0.75, "first frame fell to {:.2}", level[20] / source);
		// Halfway through it is clearly on its way, not there yet.
		let middle = level[20 + glide_frames / 2] / source;
		assert!((0.45..0.8).contains(&middle), "halfway it was at {middle:.2}");
		// And it settles at the new level.
		let settled = level[20 + glide_frames + 5] / source;
		assert!((0.2..0.3).contains(&settled), "it settled at {settled:.2}");
	}

	#[test]
	fn a_dragged_volume_follows_the_hand_without_jumping() {
		// Down from full to a fifth in 0.8 s, a change every 80 ms, as the
		// dashboard sends them.
		let steps = 10;
		let hand = |step: usize| 1.0 - 0.8 * step as f32 / steps as f32;
		let run = |dragging: bool| {
			let mut source = Source::new("1");
			source.snap = false;
			let mut mixer = Mixer::new();
			mixer.set_dragging(dragging);
			let mut heard = Vec::new();
			for step in 1..=steps {
				for _ in 0..4 {
					source.applied = source.step(hand(step), 20, mixer.glide_ms);
					heard.push(source.applied);
				}
			}
			heard
		};
		let dragged = run(true);
		// Never more than a small step from one frame to the next
		let mut before = 1.0;
		for level in &dragged {
			assert!(*level <= before && before - level < 0.05, "from {before} to {level}");
			before = *level;
		}
		// Never further behind the hand than the change before
		for step in 1..=steps {
			let level = dragged[step * 4 - 1];
			assert!(level - hand(step) < 0.04, "at step {step} it was at {level}, not {}", hand(step));
		}
		// The glide of a single change would trail well behind
		assert!(run(false).last().unwrap() - hand(steps) > 0.1);
	}

	#[test]
	fn a_track_level_applies_within_a_frame_and_leaves_the_volume_alone() {
		let tone = crate::test_support::tone_stream(40, 16_000);
		let source = levels(&tone)[20];
		let mut mixer = Mixer::new();
		let mut sent = Vec::new();
		for (index, packet) in tone.iter().enumerate() {
			// Two songs back to back: the first levelled to half, the second to
			// a quarter.
			let level = if index < 20 { 0.5 } else { 0.25 };
			let out = mixer.mix(&[("1", Frame { level, ..frame(packet) })]).unwrap().unwrap();
			assert_eq!(out.level, 1.0, "it must not be applied a second time");
			sent.push(out.bytes.to_vec());
		}
		let level = levels(&sent);
		assert!((0.45..0.55).contains(&(level[18] / source)), "{:.2}", level[18] / source);
		// No 300ms glide: that would play the new song's start too loud.
		assert!((0.2..0.3).contains(&(level[23] / source)), "{:.2}", level[23] / source);
		assert_eq!(mixer.gain("1"), 1.0);

		// A level of 1 again is the free path again, once it has got there.
		mixer.mix(&[("1", frame(&tone[0]))]).unwrap();
		assert!(mixer.is_passthrough("1", 1.0));
		assert_eq!(mixer.mix(&[("1", frame(&tone[1]))]).unwrap().unwrap().bytes, tone[1]);
	}

	#[test]
	fn a_level_set_before_anything_plays_applies_at_once() {
		let tone = crate::test_support::tone_stream(30, 16_000);
		let loud = levels(&tone)[20];
		let mut mixer = Mixer::new();
		mixer.set_master(0.25);
		let sent: Vec<Vec<u8>> =
			tone.iter().map(|packet| mixer.mix(&[("1", frame(packet))]).unwrap().unwrap().bytes.to_vec()).collect();
		// A song starting quiet starts quiet, rather than gliding down from full.
		let early = levels(&sent)[3] / loud;
		assert!(early < 0.35, "three frames in it was still at {early:.2}");
	}

	#[test]
	fn a_glide_carries_on_across_a_download_stall() {
		let tone = crate::test_support::tone_stream(10, 16_000);
		let glide_of = |stall: bool| {
			let mut mixer = Mixer::new();
			for (index, packet) in tone.iter().enumerate() {
				if index == 5 {
					mixer.set_master(0.25);
				}
				mixer.mix(&[("1", frame(packet))]).unwrap();
			}
			if stall {
				mixer.stall("1");
			}
			mixer.mix(&[]).unwrap();
			let source = mixer.sources.iter().find(|source| source.id == "1").unwrap();
			(source.glide.is_some(), source.snap)
		};
		// A stall is a gap in the same song: the glide picks up where it was.
		assert_eq!(glide_of(true), (true, false), "a stall must not end the glide");
		// A pause or a stop still leaves the next level to apply at once.
		assert_eq!(glide_of(false), (false, true));
	}

	#[test]
	fn a_queue_fading_out_is_silent_after_one_frame() {
		let tone = tone_packet(8_000);
		let mut mixer = Mixer::new();
		mixer.mix(&[("1", frame(&tone)), ("2", frame(&tone))]).unwrap();
		mixer.fade_out("2");
		mixer.mix(&[("1", frame(&tone)), ("2", frame(&tone))]).unwrap();
		let source = mixer.sources.iter().find(|source| source.id == "2").unwrap();
		assert_eq!(source.applied, 0.0, "a queue being removed must not take a whole glide");
	}

	/// What a fresh mixer sends for `packets` at `gain`.
	fn mixed_at(mixer: &mut Mixer, gain: f32, packets: &[Vec<u8>]) -> Vec<Vec<u8>> {
		mixer.set_master(gain);
		packets.iter().map(|packet| mixer.mix(&[("1", frame(packet))]).unwrap().unwrap().bytes.to_vec()).collect()
	}

	#[test]
	fn a_new_song_after_a_stop_starts_clean() {
		let old = crate::test_support::tone_stream(30, 30_000);
		let new = crate::test_support::tone_stream(10, 3_000);
		let clean = mixed_at(&mut Mixer::new(), 0.5, &new);

		// The old song plays at full level and is stopped, then the next one
		// starts at half: none of the old song may leak into its first frames.
		let mut mixer = Mixer::new();
		for packet in &old {
			mixer.mix(&[("1", frame(packet))]).unwrap();
		}
		for _ in 0..50 {
			mixer.mix(&[]).unwrap();
		}
		assert!(mixed_at(&mut mixer, 0.5, &new) == clean, "the old song leaked in after silence");

		// The same when the old queue is removed and another takes over at once.
		let mut mixer = Mixer::new();
		for packet in &old {
			mixer.mix(&[("1", frame(packet))]).unwrap();
		}
		mixer.remove("1");
		mixer.set_master(0.5);
		let after: Vec<Vec<u8>> =
			new.iter().map(|packet| mixer.mix(&[("2", frame(packet))]).unwrap().unwrap().bytes.to_vec()).collect();
		assert!(after == clean, "the old queue leaked into the next after a removal");
	}

	#[test]
	fn a_new_track_on_the_same_queue_forgets_the_old_packets() {
		let old = crate::test_support::tone_stream(5, 30_000);
		let mut mixer = Mixer::new();
		for packet in &old {
			mixer.mix(&[("1", frame(packet))]).unwrap();
		}
		mixer.forget_recent("2");
		assert_eq!(mixer.recent.len(), WARM_FRAMES, "another queue's new track leaves these alone");
		mixer.forget_recent("1");
		assert!(mixer.recent.is_empty(), "the old song must not warm up the new one");
	}

	#[test]
	fn negative_gains_are_treated_as_silence() {
		let mut mixer = Mixer::new();
		mixer.set_master(-1.0);
		mixer.set_gain("1", -1.0);
		assert_eq!(mixer.master(), 0.0);
		assert_eq!(mixer.gain("1"), 0.0);
	}
}
