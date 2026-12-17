//! Volume, and the decision not to apply it.
//!
//! Opus carries no gain field the receiver will honour — the container's output
//! gain lives in a header Discord never sees — so changing volume means
//! decoding to PCM, scaling, and re-encoding. That is the expensive path, and
//! the whole point of this module is to avoid it: at volume 100 the frame is
//! passed through byte-for-byte, and the codec is never even constructed.
//!
//! The old TypeScript pipeline paid the decode/encode cost on every stream
//! regardless of volume, plus an ffmpeg process per track. Here it is paid only
//! by the streams that actually asked for it.
//!
//! Switching between the two modes mid-stream is legal Opus but is a
//! discontinuity in the encoder's state, which can click. A short ramp is
//! applied across the change for that reason, not for the volume change itself.

use amhra_audio::opus::{CHANNELS, FRAME_SIZE, SAMPLE_RATE};

/// Gains within this of 1.0 are treated as untouched. A listener cannot hear
/// 0.2% and it is not worth a codec round trip.
pub(crate) const UNITY_EPSILON: f32 = 0.002;

/// Frames over which a mode change is ramped, at 20ms each.
const RAMP_FRAMES: u32 = 2;

/// libopus encoder complexity for the re-encode.
///
/// The default costs 81µs a frame here against 50µs at 6, and the drop from 8
/// to 6 is where that curve bends — 10, 9 and 8 are within a few microseconds
/// of each other. What is being encoded is already a lossy 128kbps stream that
/// has been decoded and scaled, so the analysis the higher settings pay for is
/// spent on detail the source no longer has. Raise it if a listener ever
/// reports the difference; it is one constant.
const ENCODER_COMPLEXITY: i32 = 6;

/// Largest PCM buffer a single Opus packet can decode to: 120ms stereo.
pub(crate) const MAX_SAMPLES: usize = (SAMPLE_RATE as usize / 1000) * 120 * CHANNELS as usize;

#[derive(Debug, thiserror::Error)]
pub enum DspError {
	#[error("opus: {0}")]
	Opus(#[from] opus::Error),
}

/// Applies gain to Opus frames, or gets out of the way.
pub struct Volume {
	gain: f32,
	codec: Option<Codec>,
	pcm: Vec<i16>,
	encoded: Vec<u8>,
	/// Frames left in the ramp that follows a mode change.
	ramp: u32,
	/// Gain the current ramp started from.
	ramp_from: f32,
}

struct Codec {
	decoder: opus::Decoder,
	encoder: opus::Encoder,
}

impl std::fmt::Debug for Volume {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("Volume")
			.field("gain", &self.gain)
			.field("passthrough", &self.is_passthrough())
			.finish_non_exhaustive()
	}
}

impl Default for Volume {
	fn default() -> Self {
		Self::new()
	}
}

impl Volume {
	pub fn new() -> Self {
		Self {
			gain: 1.0,
			codec: None,
			pcm: vec![0; MAX_SAMPLES],
			encoded: vec![0; 4000],
			ramp: 0,
			ramp_from: 1.0,
		}
	}

	pub fn gain(&self) -> f32 {
		self.gain
	}

	/// Whether frames are currently passing through untouched.
	pub fn is_passthrough(&self) -> bool {
		(self.gain - 1.0).abs() < UNITY_EPSILON
	}

	/// Set the linear gain. 1.0 restores passthrough.
	///
	/// Takes effect on the next frame, so a volume command is audible within
	/// 20ms rather than after whatever is buffered downstream.
	pub fn set_gain(&mut self, gain: f32) {
		let gain = gain.max(0.0);
		let previous = self.gain;
		let was_passthrough = self.is_passthrough();
		self.gain = gain;
		if was_passthrough != self.is_passthrough() {
			self.ramp = RAMP_FRAMES;
			self.ramp_from = previous;
		}
		// Dropping the codec when it is not needed returns its state; keeping
		// it would hold ~30KB per idle stream for nothing.
		if self.is_passthrough() && self.ramp == 0 {
			self.codec = None;
		}
	}

	/// Process one Opus packet.
	///
	/// Returns the input slice itself when nothing needs doing, so the common
	/// case costs one comparison and no copy.
	pub fn process<'a>(&'a mut self, frame: &'a [u8]) -> Result<&'a [u8], DspError> {
		self.process_with(frame, None)
	}

	/// Process one Opus packet with `overlay` added on top after the gain:
	/// interleaved stereo PCM, one frame of it. An overlay forces the codec
	/// path even at unity gain, for as long as there is one.
	pub fn process_with<'a>(
		&'a mut self,
		frame: &'a [u8],
		overlay: Option<&[i16]>,
	) -> Result<&'a [u8], DspError> {
		if overlay.is_none() && self.is_passthrough() && self.ramp == 0 {
			// The codec an overlay needed is released with the first frame
			// that does not need it.
			self.codec = None;
			return Ok(frame);
		}
		self.ensure_codec()?;

		// Where the gain sits at the start and end of this frame. Outside a
		// ramp both are the target, so the loop below is a plain multiply.
		let (from, to) = self.ramp_bounds();

		// Split the borrows: the codec, the PCM scratch and the output buffer
		// are three fields, and the encoder needs two of them at once.
		let Self { codec, pcm, encoded, .. } = self;
		let codec = codec.as_mut().expect("constructed above");

		let samples = codec.decoder.decode(frame, pcm, false)?;
		let filled = samples * CHANNELS as usize;

		apply_gain(&mut pcm[..filled], from, to);
		if let Some(overlay) = overlay {
			add(&mut pcm[..filled], overlay);
		}

		let written = codec.encoder.encode(&pcm[..filled], encoded)?;

		self.ramp = self.ramp.saturating_sub(1);
		// Once back at unity with the ramp spent, the codec is dead weight:
		// releasing it returns ~30KB per stream that is no longer scaling. Not
		// mid-overlay, though: a fresh encoder every frame would click.
		if overlay.is_none() && self.ramp == 0 && self.is_passthrough() {
			self.codec = None;
		}
		Ok(&self.encoded[..written])
	}

	/// Encode one frame of PCM on its own, for a tick with nothing playing.
	pub fn encode_alone(&mut self, pcm: &[i16]) -> Result<&[u8], DspError> {
		self.ensure_codec()?;
		let Self { codec, encoded, .. } = self;
		let codec = codec.as_mut().expect("constructed above");
		let written = codec.encoder.encode(pcm, encoded)?;
		Ok(&self.encoded[..written])
	}

	fn ensure_codec(&mut self) -> Result<(), DspError> {
		if self.codec.is_none() {
			let decoder = opus::Decoder::new(SAMPLE_RATE, opus::Channels::Stereo)?;
			self.codec = Some(Codec { decoder, encoder: encoder()? });
		}
		Ok(())
	}

	/// Gain at the start and end of the frame about to be processed.
	fn ramp_bounds(&self) -> (f32, f32) {
		if self.ramp == 0 {
			return (self.gain, self.gain);
		}
		let steps = RAMP_FRAMES as f32;
		let done = (RAMP_FRAMES - self.ramp) as f32;
		let at = |position: f32| self.ramp_from + (self.gain - self.ramp_from) * (position / steps);
		(at(done), at(done + 1.0))
	}
}

/// Mixes the tail of one track into the head of the next.
///
/// Only alive at a seam. A crossfade is the one moment both tracks must exist
/// as PCM at once, so it is also the one moment the codec cost is unavoidable —
/// but it is paid per *track change*, not per frame: a three second fade is 150
/// frames of work, against the 3000 frames an hour of playback would need if
/// the pipeline decoded everything.
///
/// Equal-power rather than linear: two uncorrelated signals summed at 0.5 each
/// are audibly quieter in the middle, which is heard as a dip rather than a
/// blend.
///
/// The seam has to be invisible at both ends, where the stream switches from
/// the source's own packets to these and back. Two things would show there:
///
/// - Cold codecs. A decoder that has seen nothing fades its first frame in,
///   and a fresh encoder takes a few frames to settle. So
///   [`Crossfader::begin`] resets all three and warms them on the frames the
///   listener has just heard.
/// - The encoder's lookahead. Its output runs a few milliseconds behind its
///   input, so a mix encoded as it comes would repeat that much at the start
///   and skip it at the end. The PCM is fed that far ahead instead, which is
///   why `mix` takes the frame *after* the one it sends: each packet out lines
///   up exactly with the source packets either side of the fade.
pub struct Crossfader {
	decoder_a: opus::Decoder,
	decoder_b: opus::Decoder,
	encoder: opus::Encoder,
	/// Samples per channel the encoder's output lags its input by.
	lookahead: usize,
	/// One decoded packet, before it joins a queue below.
	pcm: Vec<i16>,
	/// Decoded audio of each side not yet sent, interleaved stereo.
	queued_a: Vec<i16>,
	queued_b: Vec<i16>,
	/// Samples per channel of each outgoing frame whose audio is queued, oldest
	/// first: every packet out is the length of the packet it replaces.
	lengths: std::collections::VecDeque<usize>,
	mixed: Vec<i16>,
	out: Vec<u8>,
	written: usize,
}

impl std::fmt::Debug for Crossfader {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("Crossfader").finish_non_exhaustive()
	}
}

/// Which track a packet belongs to.
#[derive(Clone, Copy)]
enum Side {
	Outgoing,
	Incoming,
}

impl Crossfader {
	pub fn new() -> Result<Self, DspError> {
		let mut encoder = encoder()?;
		let lookahead = (encoder.get_lookahead()?.max(0) as usize).min(FRAME_SIZE as usize);
		Ok(Self {
			decoder_a: opus::Decoder::new(SAMPLE_RATE, opus::Channels::Stereo)?,
			decoder_b: opus::Decoder::new(SAMPLE_RATE, opus::Channels::Stereo)?,
			encoder,
			lookahead,
			pcm: vec![0; MAX_SAMPLES],
			queued_a: Vec::with_capacity(MAX_SAMPLES * 2),
			queued_b: Vec::with_capacity(MAX_SAMPLES * 2),
			lengths: std::collections::VecDeque::new(),
			mixed: Vec::with_capacity(MAX_SAMPLES),
			out: vec![0; 4000],
			written: 0,
		})
	}

	/// Get ready for a seam.
	///
	/// `heard` is the outgoing track's last few packets sent as they were,
	/// oldest first, empty when there were none; `outgoing` and `incoming` are
	/// the first packet of each track the fade will cover. Nothing is sent
	/// from here.
	pub fn begin(
		&mut self,
		heard: &[&[u8]],
		outgoing: &[u8],
		incoming: &[u8],
	) -> Result<(), DspError> {
		self.decoder_a.reset_state()?;
		self.decoder_b.reset_state()?;
		self.encoder.reset_state()?;
		self.queued_a.clear();
		self.queued_b.clear();
		self.lengths.clear();

		// What the listener has just heard, so the decoder and the encoder
		// both start from where the stream is rather than from silence. An
		// encoder takes a few frames to settle after a reset; fed only the
		// fade, its first frames come out audibly quiet. The incoming track
		// had not started yet, so its side of all this is silence.
		let mut primes = Vec::with_capacity(heard.len().max(1));
		for packet in heard {
			primes.push(self.decode(Side::Outgoing, packet)?);
		}
		if primes.is_empty() {
			self.queued_a.resize(FRAME_SIZE as usize * CHANNELS as usize, 0);
			primes.push(FRAME_SIZE as usize);
		}
		self.queued_b.resize(self.queued_a.len(), 0);
		let first = self.decode(Side::Outgoing, outgoing)?;
		self.decode(Side::Incoming, incoming)?;
		self.lengths.push_back(first);

		// Fed ahead by the lookahead, so what comes out lines up with what
		// went in. The packets this primes the encoder with are not sent: the
		// listener already has that audio from the source itself.
		let skip = self.lookahead * CHANNELS as usize;
		self.queued_a.drain(..skip.min(self.queued_a.len()));
		self.queued_b.drain(..skip.min(self.queued_b.len()));
		for samples in primes {
			self.encode(samples, 0.0)?;
		}
		Ok(())
	}

	/// The incoming track jumped mid-fade (a seek): start its side again at
	/// `incoming`, the next packet the fade covers, with its decoder warmed on
	/// `before`, the packets just ahead of it, oldest first.
	///
	/// Only the incoming side is touched. The encoder and the outgoing side
	/// carry on as they were, so the level of the track going out does not
	/// jump the way a fresh [`Crossfader::begin`] would make it.
	pub fn reseat_incoming(&mut self, before: &[&[u8]], incoming: &[u8]) -> Result<(), DspError> {
		self.decoder_b.reset_state()?;
		for packet in before {
			self.queued_b.clear();
			self.decode(Side::Incoming, packet)?;
		}
		self.queued_b.clear();
		self.decode(Side::Incoming, incoming)?;
		// Line up with the outgoing side: the head of this packet that the
		// lookahead already covered went out in the last packet sent.
		let keep = self.queued_a.len();
		if self.queued_b.len() > keep {
			self.queued_b.drain(..self.queued_b.len() - keep);
		} else {
			let short = keep - self.queued_b.len();
			self.queued_b.splice(0..0, std::iter::repeat_n(0, short));
		}
		Ok(())
	}

	/// The bytes produced by the last `mix`.
	///
	/// Separate from `mix` so a caller holding other borrows can finish with
	/// them before taking this one.
	pub fn output(&self) -> &[u8] {
		&self.out[..self.written]
	}

	/// Mix one frame of each track. `progress` runs 0.0 (all outgoing) to 1.0
	/// (all incoming).
	///
	/// The packets given are the ones *after* the frame this sends: the frame
	/// itself was taken in by the previous call, or by `begin`.
	pub fn mix(
		&mut self,
		outgoing: &[u8],
		incoming: &[u8],
		progress: f32,
	) -> Result<&[u8], DspError> {
		let length = self.decode(Side::Outgoing, outgoing)?;
		self.decode(Side::Incoming, incoming)?;
		self.lengths.push_back(length);
		let sending = self.lengths.pop_front().unwrap_or(FRAME_SIZE as usize);
		self.encode(sending, progress)?;
		Ok(&self.out[..self.written])
	}

	/// Decode a packet onto the end of its side's queue, returning its length
	/// in samples per channel.
	fn decode(&mut self, side: Side, packet: &[u8]) -> Result<usize, DspError> {
		let (decoder, queue) = match side {
			Side::Outgoing => (&mut self.decoder_a, &mut self.queued_a),
			Side::Incoming => (&mut self.decoder_b, &mut self.queued_b),
		};
		let samples = decoder.decode(packet, &mut self.pcm, false)?;
		queue.extend_from_slice(&self.pcm[..samples * CHANNELS as usize]);
		Ok(samples)
	}

	/// Mix the oldest `samples` per channel of both queues and encode them.
	fn encode(&mut self, samples: usize, progress: f32) -> Result<(), DspError> {
		let progress = progress.clamp(0.0, 1.0);
		let angle = progress * std::f32::consts::FRAC_PI_2;
		let (gain_a, gain_b) = (angle.cos(), angle.sin());
		let wanted = samples * CHANNELS as usize;

		// A side shorter than the frame — packets of different lengths, which
		// a single YouTube stream does not mix — is padded with silence rather
		// than holding the other back.
		for queue in [&mut self.queued_a, &mut self.queued_b] {
			if queue.len() < wanted {
				queue.resize(wanted, 0);
			}
		}

		self.mixed.clear();
		self.mixed.extend(self.queued_a[..wanted].iter().zip(&self.queued_b[..wanted]).map(
			|(a, b)| {
				let mixed = *a as f32 * gain_a + *b as f32 * gain_b;
				mixed.clamp(i16::MIN as f32, i16::MAX as f32) as i16
			},
		));
		self.queued_a.drain(..wanted);
		self.queued_b.drain(..wanted);

		self.written = self.encoder.encode(&self.mixed, &mut self.out)?;
		Ok(())
	}
}

/// The encoder every re-encoding path shares.
///
/// Matched to what YouTube's Opus is already encoded at, so a volume change or
/// a mix is not also a quality change.
pub(crate) fn encoder() -> Result<opus::Encoder, DspError> {
	let mut encoder =
		opus::Encoder::new(SAMPLE_RATE, opus::Channels::Stereo, opus::Application::Audio)?;
	encoder.set_bitrate(opus::Bitrate::Bits(128_000))?;
	encoder.set_complexity(ENCODER_COMPLEXITY)?;
	Ok(encoder)
}

/// Scale a block of PCM, sliding the gain from `from` to `to` across it.
///
/// Pulled out because this is the part with an exact right answer: a lossy
/// codec round trip does not preserve amplitudes closely enough to assert on,
/// but this does.
fn apply_gain(pcm: &mut [i16], from: f32, to: f32) {
	const LOW: f32 = i16::MIN as f32;
	const HIGH: f32 = i16::MAX as f32;

	// Outside a ramp — which is all but two frames of a volume change — the gain
	// is one constant for the whole block, and the loop is a multiply the
	// compiler can put through the vector unit. Written as one branch rather
	// than leaving the interpolation in place because a per-sample divide and an
	// index-to-float conversion are what stop that from happening.
	if from == to {
		for sample in pcm.iter_mut() {
			// Saturating rather than wrapping: a wrap turns a loud passage into
			// white noise, which is the worst way for a volume control to fail.
			*sample = (*sample as f32 * from).clamp(LOW, HIGH) as i16;
		}
		return;
	}

	let step = (to - from) / pcm.len().max(1) as f32;
	for (index, sample) in pcm.iter_mut().enumerate() {
		let gain = from + step * index as f32;
		*sample = (*sample as f32 * gain).clamp(LOW, HIGH) as i16;
	}
}

/// Sum `overlay` into `pcm`, saturating. A shorter overlay leaves the rest as
/// it was.
fn add(pcm: &mut [i16], overlay: &[i16]) {
	for (sample, extra) in pcm.iter_mut().zip(overlay) {
		*sample = sample.saturating_add(*extra);
	}
}

/// Samples per channel in a standard frame, re-exported for callers sizing
/// buffers.
pub const STANDARD_FRAME: u32 = FRAME_SIZE;

#[cfg(test)]
mod tests {
	use super::*;

	/// A real Opus packet, made by encoding a tone.
	fn tone_packet(amplitude: i16) -> Vec<u8> {
		let mut encoder =
			opus::Encoder::new(SAMPLE_RATE, opus::Channels::Stereo, opus::Application::Audio)
				.unwrap();
		let mut pcm = vec![0i16; FRAME_SIZE as usize * CHANNELS as usize];
		for (index, sample) in pcm.iter_mut().enumerate() {
			let phase = (index / CHANNELS as usize) as f32 / SAMPLE_RATE as f32;
			*sample = ((phase * 440.0 * std::f32::consts::TAU).sin() * amplitude as f32) as i16;
		}
		let mut out = vec![0u8; 4000];
		let written = encoder.encode(&pcm, &mut out).unwrap();
		out.truncate(written);
		out
	}

	fn decode_peak(packet: &[u8]) -> i32 {
		let mut decoder = opus::Decoder::new(SAMPLE_RATE, opus::Channels::Stereo).unwrap();
		let mut pcm = vec![0i16; MAX_SAMPLES];
		let samples = decoder.decode(packet, &mut pcm, false).unwrap();
		pcm[..samples * CHANNELS as usize].iter().map(|s| (*s as i32).abs()).max().unwrap_or(0)
	}

	#[test]
	fn an_overlay_is_heard_over_the_frame_even_at_unity_gain() {
		let quiet = tone_packet(1_000);
		let mut volume = Volume::new();
		let overlay = vec![12_000i16; FRAME_SIZE as usize * CHANNELS as usize];
		let mixed = volume.process_with(&quiet, Some(&overlay)).unwrap().to_vec();
		assert_ne!(mixed, quiet, "an overlay cannot pass through untouched");
		assert!(decode_peak(&mixed) > 8_000, "the overlay is in the output");
		// And without one, back to passthrough.
		assert_eq!(volume.process(&quiet).unwrap(), &quiet[..]);
	}

	#[test]
	fn pcm_alone_encodes_to_a_full_frame() {
		let mut volume = Volume::new();
		let pcm = vec![6_000i16; FRAME_SIZE as usize * CHANNELS as usize];
		let packet = volume.encode_alone(&pcm).unwrap().to_vec();
		let mut decoder = opus::Decoder::new(SAMPLE_RATE, opus::Channels::Stereo).unwrap();
		let mut out = vec![0i16; MAX_SAMPLES];
		assert_eq!(decoder.decode(&packet, &mut out, false).unwrap(), FRAME_SIZE as usize);
	}

	#[test]
	fn adding_saturates_rather_than_wrapping() {
		let mut pcm = [i16::MAX - 10, i16::MIN + 10, 100];
		add(&mut pcm, &[100, -100]);
		assert_eq!(pcm, [i16::MAX, i16::MIN, 100]);
	}

	#[test]
	fn unity_gain_is_byte_for_byte_passthrough() {
		let packet = tone_packet(8_000);
		let mut volume = Volume::new();
		assert!(volume.is_passthrough());

		let out = volume.process(&packet).unwrap();
		assert_eq!(out, packet.as_slice(), "unity gain must not re-encode");
		// And no codec was ever built.
		assert!(volume.codec.is_none(), "passthrough must not construct a codec");
	}

	#[test]
	fn near_unity_gains_still_pass_through() {
		let packet = tone_packet(8_000);
		let mut volume = Volume::new();
		volume.set_gain(1.001);
		assert_eq!(volume.process(&packet).unwrap(), packet.as_slice());
	}

	#[test]
	fn gain_scales_samples_exactly() {
		let mut pcm = vec![1000i16; 8];
		apply_gain(&mut pcm, 0.5, 0.5);
		assert!(pcm.iter().all(|sample| *sample == 500));

		let mut pcm = vec![-1000i16; 8];
		apply_gain(&mut pcm, 2.0, 2.0);
		assert!(pcm.iter().all(|sample| *sample == -2000));

		let mut pcm = vec![1234i16; 4];
		apply_gain(&mut pcm, 0.0, 0.0);
		assert!(pcm.iter().all(|sample| *sample == 0));
	}

	#[test]
	fn gain_slides_smoothly_across_a_ramp() {
		let mut pcm = vec![1000i16; 4];
		apply_gain(&mut pcm, 0.0, 1.0);
		// Monotonically rising, starting at silence, never overshooting.
		assert_eq!(pcm[0], 0);
		assert!(pcm.windows(2).all(|pair| pair[1] > pair[0]));
		assert!(pcm.iter().all(|sample| *sample <= 1000));
	}

	#[test]
	fn clipping_saturates_rather_than_wrapping() {
		// The failure this guards against turns the loudest passage into noise.
		let mut pcm = vec![30_000i16, -30_000, 20_000, -20_000];
		apply_gain(&mut pcm, 4.0, 4.0);
		assert_eq!(pcm, vec![i16::MAX, i16::MIN, i16::MAX, i16::MIN]);
	}

	#[test]
	fn scaling_down_makes_the_stream_quieter_end_to_end() {
		// Through a real codec the exact ratio is not stable, but the direction
		// is: the same source at half gain must come out quieter.
		let packet = tone_packet(16_000);
		let peak_at = |gain: f32| {
			let mut volume = Volume::new();
			volume.set_gain(gain);
			// Let the encoder reach steady state before measuring.
			let mut peak = 0;
			for _ in 0..10 {
				peak = decode_peak(volume.process(&packet).unwrap());
			}
			peak
		};
		let loud = peak_at(0.99);
		let quiet = peak_at(0.3);
		assert!(quiet < loud, "0.3 gain ({quiet}) should be quieter than 0.99 ({loud})");
	}

	#[test]
	fn zero_gain_produces_effectively_silence() {
		let packet = tone_packet(16_000);
		let mut volume = Volume::new();
		volume.set_gain(0.0);
		let mut peak = i32::MAX;
		for _ in 0..10 {
			peak = decode_peak(volume.process(&packet).unwrap());
		}
		// Not exactly zero: the encoder emits its own low-level noise floor.
		assert!(peak < 200, "expected near-silence, got a peak of {peak}");
	}

	#[test]
	fn a_crossfade_starts_on_the_old_track_and_ends_on_the_new() {
		let quiet = tone_packet(4_000);
		let loud = tone_packet(24_000);
		let mut fader = Crossfader::new().unwrap();
		fader.begin(&[], &loud, &quiet).unwrap();

		// At the start the outgoing track dominates, at the end the incoming
		// one does. Peaks are compared rather than exact values because the
		// mixing happens either side of a lossy codec.
		let start = decode_peak(fader.mix(&loud, &quiet, 0.0).unwrap());
		for _ in 0..5 {
			fader.mix(&loud, &quiet, 0.5).unwrap();
		}
		let end = decode_peak(fader.mix(&loud, &quiet, 1.0).unwrap());
		assert!(start > end, "the fade ran the wrong way: {start} then {end}");
	}

	#[test]
	fn the_middle_of_a_fade_does_not_dip() {
		// The reason for equal-power gains: linear ones sum to a hole in the
		// middle. Both halves of a fade should stay within reach of the source.
		let tone = tone_packet(16_000);
		let mut fader = Crossfader::new().unwrap();
		fader.begin(&[&tone], &tone, &tone).unwrap();
		let mut peaks = Vec::new();
		for step in 0..=4 {
			let mut peak = 0;
			for _ in 0..4 {
				peak = decode_peak(fader.mix(&tone, &tone, step as f32 / 4.0).unwrap());
			}
			peaks.push(peak);
		}
		let lowest = *peaks.iter().min().unwrap();
		let highest = *peaks.iter().max().unwrap();
		assert!(
			lowest as f32 > highest as f32 * 0.5,
			"the fade dipped: {peaks:?}"
		);
	}

	#[test]
	fn a_fade_comes_in_at_the_level_of_the_stream_it_joins() {
		// What a listener hears: the source's own packets, then the fade's.
		// Primed on what was just sent, the first mixed frames should be about
		// as loud as the frames before them, not fading in from a cold codec.
		// One continuous tone across packets, as a real track is.
		let mut source_encoder = encoder().unwrap();
		let mut phase = 0usize;
		let mut next_packet = || {
			let mut pcm = vec![0i16; FRAME_SIZE as usize * CHANNELS as usize];
			for frame in pcm.chunks_mut(CHANNELS as usize) {
				let t = phase as f32 / SAMPLE_RATE as f32;
				frame.fill(((t * 440.0 * std::f32::consts::TAU).sin() * 16_000.0) as i16);
				phase += 1;
			}
			let mut out = vec![0u8; 4000];
			let written = source_encoder.encode(&pcm, &mut out).unwrap();
			out.truncate(written);
			out
		};
		let packets: Vec<Vec<u8>> = (0..20).map(|_| next_packet()).collect();
		let mut listener = opus::Decoder::new(SAMPLE_RATE, opus::Channels::Stereo).unwrap();
		let mut pcm = vec![0i16; MAX_SAMPLES];
		let mut level = |packet: &[u8]| {
			let samples = listener.decode(packet, &mut pcm, false).unwrap();
			let pcm = &pcm[..samples * CHANNELS as usize];
			(pcm.iter().map(|s| (*s as f64).powi(2)).sum::<f64>() / pcm.len() as f64).sqrt()
		};
		let mut source = 0.0;
		for packet in &packets[..10] {
			source = level(packet);
		}

		// The incoming side is silent, so the mix at progress 0 is the
		// outgoing track alone.
		let silence = encoder()
			.and_then(|mut silent| {
				let mut out = vec![0u8; 4000];
				let written = silent.encode(&vec![0i16; FRAME_SIZE as usize * CHANNELS as usize], &mut out)?;
				out.truncate(written);
				Ok(out)
			})
			.unwrap();
		let mut fader = Crossfader::new().unwrap();
		let heard: Vec<&[u8]> = packets[6..10].iter().map(Vec::as_slice).collect();
		fader.begin(&heard, &packets[10], &silence).unwrap();
		for frame in 0..4 {
			let mixed = level(fader.mix(&packets[11 + frame], &silence, 0.0).unwrap());
			let ratio = mixed / source;
			assert!(
				(0.8..1.25).contains(&ratio),
				"frame {frame} of the fade came out at {ratio:.2} of the source",
			);
		}
	}

	#[test]
	fn negative_gains_are_treated_as_silence() {
		let mut volume = Volume::new();
		volume.set_gain(-2.0);
		assert_eq!(volume.gain(), 0.0);
	}
}
