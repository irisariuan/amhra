//! How loud a track is, and the gain that brings it to the common level.
//!
//! The measure is ITU-R BS.1770 integrated loudness, the one YouTube and
//! Spotify level their songs by: the audio is filtered to weigh frequencies as
//! an ear does, and the quiet stretches are left out so a long intro does not
//! make a loud song look quiet.
//!
//! The result is ONE gain for the whole track. The level is not chased as the
//! song plays: that is a compressor, and it would flatten a song's own quiet
//! and loud parts.
//!
//! A track is read in one-second chunks, a chunk per call, always from the
//! middle of the widest stretch not measured yet. So a song already
//! downloaded has a good estimate after a handful of chunks from all over it,
//! one still downloading is measured as it lands, and a ten-hour mix costs no
//! more than an ordinary song.

use amhra_audio::CacheReader;
use amhra_audio::opus::{CHANNELS, SAMPLE_RATE};

use crate::dsp::MAX_SAMPLES;

/// The level every track is brought to, in LUFS. YouTube's own.
const TARGET_LUFS: f64 = -14.0;

/// The most a quiet track is turned up. Beyond this it is mostly noise that
/// gets louder.
const MAX_BOOST_DB: f64 = 12.0;

/// Where a boost must leave the loudest sample, in dB under full scale, so
/// turning a track up does not clip it.
const PEAK_CEILING_DB: f64 = -1.0;

/// A gain smaller than this is not applied: nobody hears it, and leaving the
/// frames alone saves the re-encode.
const DEAD_ZONE_DB: f64 = 0.5;

/// How far a better estimate must be from the gain in use to replace it while
/// a track is still being measured, so the level is not nudged all the time.
const HOLD_DB: f64 = 0.7;

const CHUNK_FRAMES: usize = 50;
/// Frames decoded ahead of a chunk to settle the decoder and the filters.
const WARM_FRAMES: usize = 4;
/// Measuring stops once no stretch wider than the track over this is left.
const SPREAD: usize = 120;

/// Interleaved samples in 100ms. A gating block is four of these.
const STEP_SAMPLES: usize = SAMPLE_RATE as usize / 10 * CHANNELS as usize;

/// A track still downloading is not turned up until this much of it is there:
/// a quiet intro says nothing about the song, and a boost based on it would
/// be loud when the song comes in. Turning down is always safe.
const BOOST_AFTER_FRAMES: usize = 30 * CHUNK_FRAMES;

/// A two-pole filter, in transposed direct form II.
#[derive(Clone, Copy)]
pub(crate) struct Biquad {
	b: [f64; 3],
	a: [f64; 2],
	z: [f64; 2],
}

impl Biquad {
	/// The high shelf of BS.1770 at 48kHz: what a head does to a sound.
	const SHELF: Self = Self {
		b: [1.53512485958697, -2.69169618940638, 1.19839281085285],
		a: [-1.69065929318241, 0.73248077421585],
		z: [0.0; 2],
	};
	/// Its high pass: deep bass counts for little.
	const HIGH_PASS: Self =
		Self { b: [1.0, -2.0, 1.0], a: [-1.99004745483398, 0.99007225036621], z: [0.0; 2] };

	/// What is below `cutoff` Hz, at `rate` samples a second. 12dB an octave.
	pub(crate) fn low_pass(cutoff: f64, rate: f64) -> Self {
		Self::butterworth(cutoff, rate, |cos| (1.0 - cos) / 2.0, 2.0)
	}

	/// What is above `cutoff` Hz.
	pub(crate) fn high_pass(cutoff: f64, rate: f64) -> Self {
		Self::butterworth(cutoff, rate, |cos| (1.0 + cos) / 2.0, -2.0)
	}

	fn butterworth(cutoff: f64, rate: f64, outer: fn(f64) -> f64, middle: f64) -> Self {
		let (sin, cos) = (std::f64::consts::TAU * cutoff / rate).sin_cos();
		let alpha = sin * std::f64::consts::FRAC_1_SQRT_2;
		let scale = 1.0 / (1.0 + alpha);
		let outer = outer(cos) * scale;
		Self {
			b: [outer, middle * outer, outer],
			a: [-2.0 * cos * scale, (1.0 - alpha) * scale],
			z: [0.0; 2],
		}
	}

	pub(crate) fn run(&mut self, x: f64) -> f64 {
		let y = self.b[0] * x + self.z[0];
		self.z[0] = self.b[1] * x - self.a[0] * y + self.z[1];
		self.z[1] = self.b[2] * x - self.a[1] * y;
		y
	}
}

/// The loudness of one track, as far as it has been measured.
#[derive(Debug, Default)]
pub struct Loudness {
	/// Chunks measured, sorted.
	chunks: Vec<usize>,
	/// Mean square of every 400ms gating block, both channels summed.
	blocks: Vec<f64>,
	/// Loudest sample seen, 1 being full scale.
	peak: f64,
	/// The gain in use, in dB. `None` until something was measured.
	gain_db: Option<f64>,
	/// Nothing is left to measure.
	done: bool,
}

impl Loudness {
	/// The gain that levels the track, in dB; 0 while nothing is known.
	pub fn gain_db(&self) -> f32 {
		self.gain_db.unwrap_or(0.0) as f32
	}

	pub fn is_measured(&self) -> bool {
		self.gain_db.is_some()
	}

	/// Measure one more chunk of what `reader` holds. False when there is
	/// nothing to measure right now.
	pub fn measure(&mut self, reader: &CacheReader) -> bool {
		if self.done {
			return false;
		}
		let frames = reader.frame_count();
		let complete = reader.is_complete();
		let available = if complete { frames.div_ceil(CHUNK_FRAMES) } else { frames / CHUNK_FRAMES };
		let declared = reader.duration_ms().map(|ms| ms as usize / 1000);
		let length = declared.filter(|_| !complete).map_or(available, |declared| declared.max(available));
		let Some(chunk) = widest_gap(&self.chunks, available, (length / SPREAD).max(1)) else {
			if complete {
				self.done = true;
				self.settle(true, true);
				self.blocks = Vec::new();
			}
			return false;
		};
		let at = self.chunks.partition_point(|measured| *measured < chunk);
		self.chunks.insert(at, chunk);
		self.read_chunk(reader, chunk * CHUNK_FRAMES);
		// A quarter of a short track will do.
		let boost_after = declared.map_or(BOOST_AFTER_FRAMES, |_| BOOST_AFTER_FRAMES.min(length * CHUNK_FRAMES / 4));
		let enough = complete || frames >= boost_after;
		self.settle(false, enough);
		true
	}

	fn read_chunk(&mut self, reader: &CacheReader, first: usize) {
		let Ok(mut decoder) = opus::Decoder::new(SAMPLE_RATE, opus::Channels::Stereo) else { return };
		let mut pcm = vec![0i16; MAX_SAMPLES];
		let mut filters = [(Biquad::SHELF, Biquad::HIGH_PASS); CHANNELS as usize];
		let mut steps: Vec<f64> = Vec::with_capacity(CHUNK_FRAMES / 5);
		let (mut energy, mut counted) = (0.0, 0);
		for index in first.saturating_sub(WARM_FRAMES)..first + CHUNK_FRAMES {
			let Some(packet) = reader.frame_at(index) else { break };
			// A packet that will not decode is left out of the measure.
			let Ok(samples) = decoder.decode(packet, &mut pcm, false) else { continue };
			for frame in pcm[..samples * CHANNELS as usize].as_chunks::<{ CHANNELS as usize }>().0 {
				for (sample, (shelf, high_pass)) in frame.iter().zip(&mut filters) {
					let sample = *sample as f64 / 32768.0;
					let weighted = high_pass.run(shelf.run(sample));
					if index >= first {
						self.peak = self.peak.max(sample.abs());
						energy += weighted * weighted;
						counted += 1;
					}
				}
				if counted >= STEP_SAMPLES {
					// Summed over the channels, averaged over time.
					steps.push(energy / (counted / CHANNELS as usize) as f64);
					(energy, counted) = (0.0, 0);
				}
			}
		}
		self.blocks.extend(steps.windows(4).map(|four| four.iter().sum::<f64>() / 4.0));
	}

	/// Work out the gain again, keeping the one in use unless the new one is
	/// clearly different or final.
	fn settle(&mut self, last: bool, may_boost: bool) {
		let Some(lufs) = integrated(&self.blocks) else { return };
		let headroom = PEAK_CEILING_DB - 20.0 * self.peak.max(1e-6).log10();
		// The headroom only limits turning up: a loud track that already
		// reaches full scale is still turned down no further than its target.
		let ceiling = if may_boost { headroom.clamp(0.0, MAX_BOOST_DB) } else { 0.0 };
		let mut gain = (TARGET_LUFS - lufs).min(ceiling);
		if gain.abs() < DEAD_ZONE_DB {
			gain = 0.0;
		}
		if last || self.gain_db.is_none_or(|used| (used - gain).abs() > HOLD_DB) {
			self.gain_db = Some(gain);
		}
	}
}

/// The middle of the widest run of unmeasured chunks below `available`, if
/// one is at least `least` wide.
fn widest_gap(measured: &[usize], available: usize, least: usize) -> Option<usize> {
	let mut from = 0;
	let mut widest = (0, 0);
	for end in measured.iter().copied().chain([available]) {
		let width = end.saturating_sub(from);
		if width > widest.0 {
			widest = (width, from + width / 2);
		}
		from = end + 1;
	}
	(widest.0 >= least).then_some(widest.1)
}

fn lufs(mean_square: f64) -> f64 {
	-0.691 + 10.0 * mean_square.log10()
}

/// BS.1770's two gates: blocks that are silence are left out, then those more
/// than 10 LU under the average of the rest. `None` when all is silence.
fn integrated(blocks: &[f64]) -> Option<f64> {
	let mean = |least: f64| {
		let (sum, count) = blocks
			.iter()
			.filter(|block| **block > 0.0 && lufs(**block) > least)
			.fold((0.0, 0usize), |(sum, count), block| (sum + block, count + 1));
		(count > 0).then(|| lufs(sum / count as f64))
	};
	mean(mean(-70.0)?.max(-60.0) - 10.0)
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::test_support::{reader, tone_stream, webm};

	fn measured(name: &str, packets: &[Vec<u8>]) -> Loudness {
		let (source, path) = reader(&format!("loudness-{name}"), packets);
		let mut loudness = Loudness::default();
		while loudness.measure(&source) {}
		std::fs::remove_file(&path).ok();
		loudness
	}

	/// Integrated loudness of a stereo 440Hz tone at `amplitude`: the filter
	/// is close to flat there, so it follows from the level alone.
	fn tone_lufs(amplitude: f64) -> f64 {
		-0.691 + 20.0 * (amplitude / 32768.0).log10()
	}

	#[test]
	fn a_loud_track_is_turned_down_to_the_target() {
		let gain = measured("loud", &tone_stream(500, 20_000)).gain_db() as f64;
		let expected = TARGET_LUFS - tone_lufs(20_000.0);
		assert!((gain - expected).abs() < 0.7, "{gain:.2} against {expected:.2}");
	}

	#[test]
	fn a_quiet_track_is_turned_up_but_not_without_end() {
		let gain = measured("quiet", &tone_stream(500, 3_200)).gain_db() as f64;
		let expected = TARGET_LUFS - tone_lufs(3_200.0);
		assert!((gain - expected).abs() < 0.7, "{gain:.2} against {expected:.2}");
		assert_eq!(measured("faint", &tone_stream(500, 300)).gain_db() as f64, MAX_BOOST_DB);
	}

	#[test]
	fn a_boost_stops_where_it_would_clip() {
		// Mostly quiet, with one loud second that leaves little headroom.
		let mut packets = tone_stream(2_000, 2_500);
		packets.splice(1_000..1_010, tone_stream(10, 26_000));
		let gain = measured("peaky", &packets).gain_db();
		assert!((0.0..2.5).contains(&gain), "{gain}");
	}

	#[test]
	fn silence_does_not_make_a_track_look_quiet() {
		let loud = measured("plain", &tone_stream(500, 20_000)).gain_db();
		let mut packets = tone_stream(500, 0);
		packets.extend(tone_stream(500, 20_000));
		let padded = measured("padded", &packets).gain_db();
		assert!((loud - padded).abs() < 0.5, "{loud} against {padded}");
		assert_eq!(measured("silent", &tone_stream(200, 0)).gain_db(), 0.0);
	}

	#[test]
	fn a_track_near_the_target_is_left_alone() {
		let amplitude = 32768.0 * 10f64.powf((TARGET_LUFS + 0.691) / 20.0);
		assert_eq!(measured("level", &tone_stream(500, amplitude as i16)).gain_db(), 0.0);
	}

	#[test]
	fn a_quiet_intro_still_downloading_is_not_turned_up() {
		let packets = tone_stream(1_600, 3_200);
		let whole = webm(&packets);
		let (mut writer, feed) = amhra_audio::stream::channel();
		let mut source = CacheReader::streaming(feed);
		let mut loudness = Loudness::default();

		writer.push(&whole[..whole.len() / 5]);
		source.refresh().unwrap();
		while loudness.measure(&source) {}
		assert!(loudness.is_measured());
		// No length is declared, so nothing says how much more there is.
		assert_eq!(loudness.gain_db(), 0.0);

		writer.push(&whole[whole.len() / 5..]);
		drop(writer);
		source.refresh().unwrap();
		while loudness.measure(&source) {}
		assert!(loudness.gain_db() > 4.0, "{}", loudness.gain_db());
	}

	#[test]
	fn chunks_are_spread_and_bounded() {
		let spread = |available: usize| {
			let mut chunks: Vec<usize> = Vec::new();
			while let Some(chunk) = widest_gap(&chunks, available, (available / SPREAD).max(1)) {
				chunks.insert(chunks.partition_point(|c| *c < chunk), chunk);
			}
			chunks
		};
		assert_eq!(spread(100), (0..100).collect::<Vec<_>>(), "a short track is read whole");
		let long = spread(36_000);
		assert!(long.len() < SPREAD * 2 + 2, "{} chunks of a ten-hour mix", long.len());
		assert_eq!(widest_gap(&[], 240, 1), Some(120), "the middle comes first");
		assert_eq!(widest_gap(&[], 0, 1), None);
	}
}
