//! The two layouts YouTube's web player speaks with the audio host, learned by
//! reading what a real browser sent and got.
//!
//! What is sent is a protobuf message. What comes back is a row of parts: a
//! type, a length, and that many bytes.

/// Builds a protobuf message.
#[derive(Default)]
pub(crate) struct Message(Vec<u8>);

impl Message {
	fn varint(&mut self, mut value: u64) {
		while value > 0x7f {
			self.0.push(value as u8 | 0x80);
			value >>= 7;
		}
		self.0.push(value as u8);
	}

	pub(crate) fn number(mut self, field: u64, value: u64) -> Self {
		self.varint(field << 3);
		self.varint(value);
		self
	}

	pub(crate) fn bytes(mut self, field: u64, value: impl AsRef<[u8]>) -> Self {
		let value = value.as_ref();
		self.varint(field << 3 | 2);
		self.varint(value.len() as u64);
		self.0.extend_from_slice(value);
		self
	}

	pub(crate) fn done(self) -> Vec<u8> {
		self.0
	}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Field<'a> {
	Number(u64),
	Bytes(&'a [u8]),
}

fn take<'a>(input: &mut &'a [u8], count: u64) -> Option<&'a [u8]> {
	let (taken, rest) = input.split_at_checked(usize::try_from(count).ok()?)?;
	*input = rest;
	Some(taken)
}

fn varint(input: &mut &[u8]) -> Option<u64> {
	let mut value = 0;
	for shift in (0..64).step_by(7) {
		let byte = take(input, 1)?[0];
		value |= u64::from(byte & 0x7f) << shift;
		if byte < 0x80 {
			return Some(value);
		}
	}
	None
}

/// The fields of a message, in order. `None` when it is not one.
pub(crate) fn fields(mut input: &[u8]) -> Option<Vec<(u64, Field<'_>)>> {
	let mut found = Vec::new();
	while !input.is_empty() {
		let key = varint(&mut input)?;
		let value = match key & 7 {
			0 => Field::Number(varint(&mut input)?),
			1 => Field::Bytes(take(&mut input, 8)?),
			2 => {
				let length = varint(&mut input)?;
				Field::Bytes(take(&mut input, length)?)
			}
			5 => Field::Bytes(take(&mut input, 4)?),
			_ => return None,
		};
		found.push((key >> 3, value));
	}
	Some(found)
}

pub(crate) fn number(fields: &[(u64, Field)], wanted: u64) -> Option<u64> {
	fields.iter().find_map(|(field, value)| match value {
		Field::Number(value) if *field == wanted => Some(*value),
		_ => None,
	})
}

pub(crate) fn bytes<'a>(fields: &[(u64, Field<'a>)], wanted: u64) -> Option<&'a [u8]> {
	fields.iter().find_map(|(field, value)| match value {
		Field::Bytes(value) if *field == wanted => Some(*value),
		_ => None,
	})
}

/// A number of the row of parts: how many bits are set at the top of the first
/// byte says how many bytes it takes.
fn size(input: &mut &[u8]) -> Option<u64> {
	let first = u64::from(take(input, 1)?[0]);
	let (low, more) = match first {
		0..0x80 => return Some(first),
		0x80..0xc0 => (first & 0x3f, 1),
		0xc0..0xe0 => (first & 0x1f, 2),
		0xe0..0xf0 => (first & 0x0f, 3),
		_ => (0, 4),
	};
	let high = take(input, more)?.iter().rev().fold(0, |value, byte| value << 8 | u64::from(*byte));
	Some(if more == 4 { high } else { low + (high << (7 - more)) })
}

/// The parts of an answer. `None` when it stops in the middle of one.
pub(crate) fn parts(mut input: &[u8]) -> Option<Vec<(u64, &[u8])>> {
	let mut found = Vec::new();
	while !input.is_empty() {
		let kind = size(&mut input)?;
		let length = size(&mut input)?;
		found.push((kind, take(&mut input, length)?));
	}
	Some(found)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_message_reads_back() {
		let message = Message::default().number(28, 213_061).bytes(5, b"abc").done();
		let read = fields(&message).unwrap();
		assert_eq!(number(&read, 28), Some(213_061));
		assert_eq!(bytes(&read, 5), Some(&b"abc"[..]));
		assert_eq!(number(&read, 5), None);
		assert!(fields(&message[..message.len() - 1]).is_none());
	}

	#[test]
	fn part_lengths_of_every_width_are_read() {
		for (bytes, value) in [
			(&[0x7f][..], 127),
			(&[0x80 | 5, 3], 5 + 64 * 3),
			(&[0xc0 | 5, 3, 2], 5 + 32 * (3 + 256 * 2)),
			(&[0xe0 | 5, 3, 2, 1], 5 + 16 * (3 + 256 * 2 + 65_536)),
			(&[0xf0, 4, 3, 2, 1], 0x0102_0304),
		] {
			assert_eq!(size(&mut &bytes[..]), Some(value));
		}
	}

	#[test]
	fn a_row_of_parts_is_split_and_a_cut_one_is_refused() {
		let row = [20, 2, 9, 9, 0x80 | 21, 0, 1, 7];
		assert_eq!(parts(&row).unwrap(), [(20, &[9, 9][..]), (21, &[7][..])]);
		assert!(parts(&row[..7]).is_none());
	}
}
