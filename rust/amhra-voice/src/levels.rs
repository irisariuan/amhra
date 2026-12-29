//! How strong the bass, the middle and the high sounds of a track are, moment
//! by moment: what the dashboard's glow moves by.
//!
//! A track is read a part at a time, so a ten-hour mix costs no more at once
//! than a song. The levels are in dB, not fitted to the song: what looks good
//! is the dashboard's business.

use amhra_audio::CacheReader;

use crate::loudness::Biquad;

/// How much of a track one part covers.
pub const PART_MS: u32 = 5 * 60 * 1000;
/// How far apart the levels are. A drum hit is about twice as long.
pub const STEP_MS: u32 = 40;
/// Bass, middle, high.
pub const BANDS: usize = 3;

/// Opus decodes straight to this, which is all the high band needs, at a third
/// of the work of the full rate.
const RATE: u32 = 16_000;
const FRAME_MS: u32 = 20;
const STEP_FRAMES: usize = (STEP_MS / FRAME_MS) as usize;
/// Frames decoded ahead of a part to settle the decoder and the filters.
const WARM_FRAMES: usize = 10;
/// Longest an Opus packet can be, 120ms.
const MAX_SAMPLES: usize = RATE as usize / 1000 * 120;

/// Where the bass ends and the high sounds begin.
const BASS_HZ: f64 = 150.0;
const HIGH_HZ: f64 = 2_500.0;

/// The quietest level told apart from silence, in dB under full scale.
const FLOOR_DB: f64 = 72.0;

/// The levels of part `part` of what `reader` holds: for each step a byte for
/// each band, 0 for silence to 255 for full scale. Shorter where the track, or
/// what is downloaded of it, ends; empty past the end.
pub fn levels(reader: &CacheReader, part: usize) -> Result<Vec<u8>, opus::Error> {
	let per_part = (PART_MS / FRAME_MS) as usize;
	let first = part.saturating_mul(per_part);
	let last = first.saturating_add(per_part).min(reader.frame_count());
	if first >= last {
		return Ok(Vec::new());
	}
	let mut decoder = opus::Decoder::new(RATE, opus::Channels::Mono)?;
	let mut pcm = vec![0i16; MAX_SAMPLES];
	let rate = f64::from(RATE);
	let mut below_bass = Biquad::low_pass(BASS_HZ, rate);
	let mut above_bass = Biquad::high_pass(BASS_HZ, rate);
	let mut below_high = Biquad::low_pass(HIGH_HZ, rate);
	let mut above_high = Biquad::high_pass(HIGH_HZ, rate);

	let mut out = Vec::with_capacity((last - first).div_ceil(STEP_FRAMES) * BANDS);
	let mut energy = [0.0; BANDS];
	let mut counted = 0usize;
	for index in first.saturating_sub(WARM_FRAMES)..last {
		// A packet that will not decode counts as silence, so the rest stays in time.
		let samples = reader.frame_at(index).and_then(|packet| decoder.decode(packet, &mut pcm, false).ok()).unwrap_or(0);
		let mut sums = [0.0; BANDS];
		for sample in &pcm[..samples] {
			let x = f64::from(*sample) / 32768.0;
			let bands = [below_bass.run(x), below_high.run(above_bass.run(x)), above_high.run(x)];
			for (sum, band) in sums.iter_mut().zip(bands) {
				*sum += band * band;
			}
		}
		if index < first {
			continue;
		}
		counted += samples;
		for (total, sum) in energy.iter_mut().zip(sums) {
			*total += sum;
		}
		if (index - first + 1).is_multiple_of(STEP_FRAMES) || index + 1 == last {
			out.extend(energy.map(|sum| byte(sum / counted.max(1) as f64)));
			energy = [0.0; BANDS];
			counted = 0;
		}
	}
	Ok(out)
}

/// A mean square as a level from 0 to 255.
fn byte(mean_square: f64) -> u8 {
	let db = 10.0 * mean_square.max(1e-12).log10();
	((1.0 + db / FLOOR_DB).clamp(0.0, 1.0) * 255.0).round() as u8
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::test_support::{reader, tone_stream};

	fn of(name: &str, packets: &[Vec<u8>], part: usize) -> Vec<u8> {
		let (source, path) = reader(&format!("levels-{name}"), packets);
		let levels = levels(&source, part).unwrap();
		std::fs::remove_file(&path).ok();
		levels
	}

	#[test]
	fn a_tone_is_loud_in_its_own_band() {
		// 440Hz, which is in the middle.
		let levels = of("tone", &tone_stream(200, 16_000), 0);
		assert_eq!(levels.len(), 100 * BANDS);
		let step = &levels[50 * BANDS..51 * BANDS];
		assert!(step[1] > 200, "{step:?}");
		assert!(step[1] > step[0] + 40 && step[1] > step[2] + 40, "{step:?}");
	}

	#[test]
	fn silence_and_sound_are_where_they_are_in_the_track() {
		let mut packets = tone_stream(100, 0);
		packets.extend(tone_stream(101, 16_000));
		let levels = of("gap", &packets, 0);
		assert_eq!(levels.len(), 101 * BANDS, "an odd frame at the end has a step of its own");
		assert!(levels[40 * BANDS + 1] < 10);
		assert!(levels[60 * BANDS + 1] > 200);
	}

	#[test]
	fn past_the_end_there_is_nothing() {
		let packets = tone_stream(50, 16_000);
		assert!(of("end", &packets, 1).is_empty());
		assert!(of("far", &packets, usize::MAX).is_empty());
	}
}
