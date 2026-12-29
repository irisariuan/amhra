//! Discord voice: gateway v8, UDP transport, RTP framing, transport
//! encryption, and (next) DAVE end-to-end encryption.

pub mod crypto;
pub mod dave;
pub mod dsp;
pub mod gateway;
pub mod levels;
pub mod loudness;
pub mod mixer;
pub mod player;
pub mod receive;
pub mod stretch;
pub mod udp;
pub mod wire;

#[cfg(test)]
mod test_support;

pub use gateway::{ConnectionInfo, Event, GatewayError, GatewayHandle};
pub use mixer::Mixer;
pub use player::{Player, Tick};
pub use crypto::{CryptoError, OpenError, Opener, RtpHeader, SILENCE_FRAME, Session};
pub use udp::{Discovered, UdpError, VoiceUdp};
pub use wire::{EncryptionMode, Opcode};
