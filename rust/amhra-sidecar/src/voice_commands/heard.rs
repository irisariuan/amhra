//! Whose voice the sidecar listens to at all.
//!
//! Only Amhra users, who agreed to the terms, and only while they leave voice
//! commands on: the bot names them with `SetVoiceUsers`. Anyone else's audio
//! is dropped before the spotter, so nothing of theirs is heard, transcribed
//! or kept as a wake clip. Until the bot says who, nobody is heard.

use std::collections::HashSet;
use std::sync::{LazyLock, RwLock};

static HEARD: LazyLock<RwLock<HashSet<u64>>> = LazyLock::new(|| RwLock::new(HashSet::new()));

/// Hear these members, and only these, from now on.
pub fn set_heard(users: impl IntoIterator<Item = u64>) {
	if let Ok(mut heard) = HEARD.write() {
		*heard = users.into_iter().collect();
	}
}

/// Whether this member's voice may be listened to.
pub fn hears(user_id: u64) -> bool {
	HEARD.read().is_ok_and(|heard| heard.contains(&user_id))
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn only_those_named_are_heard() {
		set_heard([1, 2]);
		assert!(hears(1));
		assert!(!hears(3));
		set_heard([3]);
		assert!(!hears(1));
		assert!(hears(3));
		set_heard([]);
		assert!(!hears(3));
	}
}
