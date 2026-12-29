//! Requests over QUIC (HTTP/3), which browsers use with YouTube when the
//! network lets them. YouTube was seen to ask for a sign-in more often over
//! HTTP/2, see `docs/YOUTUBE_BROWSER_CHECK.md`.
//!
//! reqwest can do this too, but only behind a build flag for the whole
//! workspace and with a second crypto library.

use std::collections::HashMap;
use std::io::Read;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use bytes::{Buf, Bytes, BytesMut};
use h3::client::SendRequest;
use h3_quinn::OpenStreams;
use quinn::crypto::rustls::QuicClientConfig;
use reqwest::StatusCode;
use reqwest::header::{CONTENT_ENCODING, HeaderMap};
use rustls_platform_verifier::BuilderVerifierExt;
use tokio::sync::Mutex;

use crate::web::{ANSWER_TIME, say};

/// Longest wait for a connection, for each address tried. A network that
/// blocks QUIC drops it without a word, so this is what it costs to find out.
const CONNECT_TIME: Duration = Duration::from_secs(2);
/// Far more than any page: an answer that never ends must not fill the memory.
const LARGEST_ANSWER: usize = 64 * 1024 * 1024;

pub(crate) type Error = Box<dyn std::error::Error + Send + Sync>;

pub(crate) struct Reply {
	pub status: StatusCode,
	pub headers: HeaderMap,
	pub body: Bytes,
}

type Sender = SendRequest<OpenStreams, Bytes>;

pub(crate) struct Quic {
	config: quinn::ClientConfig,
	known: Mutex<Known>,
}

/// What earlier connections taught.
#[derive(Default)]
struct Known {
	/// Open connections by host. One that could not be made is `None`, and is
	/// not tried again: each try would cost [`CONNECT_TIME`].
	hosts: HashMap<String, Option<Sender>>,
	/// Whether the first connection that worked was over IPv6. The others try
	/// that first, as YouTube may tie the audio to the address the page went to.
	ipv6: Option<bool>,
	/// The network drops QUIC, so no host is worth the wait.
	dropped: bool,
}

/// No host answered at all, rather than one that said no.
#[derive(Debug, thiserror::Error)]
#[error("no answer")]
struct Silence;

impl Quic {
	/// Trusts whom the system trusts.
	pub(crate) fn new() -> Result<Self, Error> {
		Self::trusting(
			rustls::ClientConfig::builder_with_provider(provider())
				.with_protocol_versions(&[&rustls::version::TLS13])?
				.with_platform_verifier()?
				.with_no_client_auth(),
		)
	}

	fn trusting(mut tls: rustls::ClientConfig) -> Result<Self, Error> {
		tls.alpn_protocols = vec![b"h3".to_vec()];
		let config = quinn::ClientConfig::new(Arc::new(QuicClientConfig::try_from(tls)?));
		Ok(Self { config, known: Mutex::default() })
	}

	/// Whether any host was reached so far.
	pub(crate) async fn works(&self) -> bool {
		self.known.lock().await.ipv6.is_some()
	}

	/// The answer, or `None` when this host cannot be asked over QUIC and has to
	/// be asked another way.
	pub(crate) async fn send(&self, request: &http::Request<Bytes>) -> Option<Reply> {
		// A connection kept from the last request may have ended since.
		for _ in 0..2 {
			let (sender, kept) = self.sender(request.uri()).await?;
			match tokio::time::timeout(ANSWER_TIME, exchange(sender, request)).await {
				Ok(Ok(reply)) => return Some(reply),
				_ => self.drop_host(request.uri(), kept).await,
			}
			if !kept {
				break;
			}
		}
		None
	}

	/// A way to send to this host, and whether it is one from before.
	async fn sender(&self, uri: &http::Uri) -> Option<(Sender, bool)> {
		let host = uri.host()?;
		let mut known = self.known.lock().await;
		if known.dropped {
			return None;
		}
		if let Some(held) = known.hosts.get(host) {
			return held.clone().map(|sender| (sender, true));
		}
		let made = self.connect(host, uri.port_u16().unwrap_or(443), known.ipv6).await;
		say(&match &made {
			Ok((_, address)) => {
				format!("talking to {host} over QUIC (IPv{})", if address.is_ipv6() { 6 } else { 4 })
			}
			Err(error) => format!("no QUIC to {host} ({error}); using HTTP/2"),
		});
		match &made {
			Ok((_, address)) => {
				known.ipv6.get_or_insert(address.is_ipv6());
			}
			Err(error) => known.dropped = known.ipv6.is_none() && error.is::<Silence>(),
		}
		let sender = made.ok().map(|(sender, _)| sender);
		known.hosts.insert(host.to_owned(), sender.clone());
		sender.map(|sender| (sender, false))
	}

	/// Forget an old connection, so that a new one is made; one that failed at
	/// once is not worth another.
	async fn drop_host(&self, uri: &http::Uri, kept: bool) {
		let Some(host) = uri.host() else { return };
		let mut known = self.known.lock().await;
		if kept {
			known.hosts.remove(host);
		} else {
			known.hosts.insert(host.to_owned(), None);
		}
	}

	async fn connect(
		&self,
		host: &str,
		port: u16,
		ipv6: Option<bool>,
	) -> Result<(Sender, SocketAddr), Error> {
		let mut found: Vec<SocketAddr> = tokio::net::lookup_host((host, port)).await?.collect();
		if let Some(ipv6) = ipv6 {
			// Keeps the order within each kind.
			found.sort_by_key(|address| address.is_ipv6() != ipv6);
		}
		// The first of each kind, in the system's order: one kind may not work.
		let first = found.first().copied().ok_or("no address")?;
		let other = found.iter().copied().find(|address| address.is_ipv6() != first.is_ipv6());
		// Kept over a silence: a host that said no shows that QUIC gets through.
		let mut refusal: Option<Error> = None;
		for address in std::iter::once(first).chain(other) {
			match tokio::time::timeout(CONNECT_TIME, self.open(host, address)).await {
				Ok(Ok(sender)) => return Ok((sender, address)),
				// Failed on this side, as with IPv6 turned off: no word from the host.
				Ok(Err(error))
					if error.is::<std::io::Error>() || error.is::<quinn::ConnectError>() => {}
				Ok(Err(error)) => refusal = Some(error),
				Err(_) => {}
			}
		}
		Err(refusal.unwrap_or_else(|| Silence.into()))
	}

	async fn open(&self, host: &str, address: SocketAddr) -> Result<Sender, Error> {
		let local: SocketAddr = if address.is_ipv6() {
			(Ipv6Addr::UNSPECIFIED, 0).into()
		} else {
			(Ipv4Addr::UNSPECIFIED, 0).into()
		};
		let endpoint = quinn::Endpoint::client(local)?;
		let connection = endpoint.connect_with(self.config.clone(), address, host)?.await?;
		let (mut driver, sender) = h3::client::new(h3_quinn::Connection::new(connection)).await?;
		tokio::spawn(async move { driver.wait_idle().await });
		Ok(sender)
	}
}

fn provider() -> Arc<rustls::crypto::CryptoProvider> {
	Arc::new(rustls::crypto::ring::default_provider())
}

async fn exchange(mut sender: Sender, request: &http::Request<Bytes>) -> Result<Reply, Error> {
	let (parts, body) = request.clone().into_parts();
	let mut stream = sender.send_request(http::Request::from_parts(parts, ())).await?;
	if !body.is_empty() {
		stream.send_data(body).await?;
	}
	stream.finish().await?;
	let answer = stream.recv_response().await?;
	let mut body = BytesMut::new();
	while let Some(mut data) = stream.recv_data().await? {
		if body.len() + data.remaining() > LARGEST_ANSWER {
			return Err("the answer is too large".into());
		}
		while data.has_remaining() {
			let part = data.chunk();
			body.extend_from_slice(part);
			let length = part.len();
			data.advance(length);
		}
	}
	let mut body = body.freeze();
	if answer.headers().get(CONTENT_ENCODING).is_some_and(|encoding| encoding == "gzip") {
		let mut plain = Vec::new();
		flate2::read::GzDecoder::new(&body[..])
			.take(LARGEST_ANSWER as u64)
			.read_to_end(&mut plain)?;
		body = plain.into();
	}
	let (head, ()) = answer.into_parts();
	Ok(Reply { status: head.status, headers: head.headers, body })
}

#[cfg(test)]
mod tests {
	use std::io::Write;

	use super::*;

	/// A server that gives a request's path, cookie and body back, zipped when
	/// asked, and a client that trusts it.
	fn server() -> (u16, Quic) {
		let made = rcgen::generate_simple_self_signed(["localhost".to_owned()]).unwrap();
		let cert = made.cert.der().clone();
		let key = rustls::pki_types::PrivatePkcs8KeyDer::from(made.signing_key.serialize_der());
		let mut tls = rustls::ServerConfig::builder_with_provider(provider())
			.with_protocol_versions(&[&rustls::version::TLS13])
			.unwrap()
			.with_no_client_auth()
			.with_single_cert(vec![cert.clone()], key.into())
			.unwrap();
		tls.alpn_protocols = vec![b"h3".to_vec()];
		let crypto = quinn::crypto::rustls::QuicServerConfig::try_from(tls).unwrap();
		let endpoint = quinn::Endpoint::server(
			quinn::ServerConfig::with_crypto(Arc::new(crypto)),
			(Ipv4Addr::LOCALHOST, 0).into(),
		)
		.unwrap();
		let port = endpoint.local_addr().unwrap().port();
		tokio::spawn(async move {
			while let Some(incoming) = endpoint.accept().await {
				tokio::spawn(serve(incoming));
			}
		});

		let mut roots = rustls::RootCertStore::empty();
		roots.add(cert).unwrap();
		let tls = rustls::ClientConfig::builder_with_provider(provider())
			.with_protocol_versions(&[&rustls::version::TLS13])
			.unwrap()
			.with_root_certificates(roots)
			.with_no_client_auth();
		(port, Quic::trusting(tls).unwrap())
	}

	async fn serve(incoming: quinn::Incoming) {
		let connection = incoming.await.unwrap();
		let id = connection.stable_id();
		let mut requests: h3::server::Connection<_, Bytes> =
			h3::server::Connection::new(h3_quinn::Connection::new(connection.clone())).await.unwrap();
		while let Ok(Some(request)) = requests.accept().await {
			let (request, mut stream) = request.resolve_request().await.unwrap();
			if request.uri().path() == "/hang-up" {
				connection.close(0u8.into(), b"");
				return;
			}
			let mut text = format!("{} {:?} ", request.uri().path(), request.headers().get("cookie"));
			while let Some(mut data) = stream.recv_data().await.unwrap() {
				text += std::str::from_utf8(&data.copy_to_bytes(data.remaining())).unwrap();
			}
			let mut answer = http::Response::builder().header("connection-id", id);
			let mut body = text.into_bytes();
			if request.headers().get("accept-encoding").is_some() {
				answer = answer.header("content-encoding", "gzip");
				let mut zip = flate2::write::GzEncoder::new(Vec::new(), Default::default());
				zip.write_all(&body).unwrap();
				body = zip.finish().unwrap();
			}
			stream.send_response(answer.body(()).unwrap()).await.unwrap();
			stream.send_data(body.into()).await.unwrap();
			stream.finish().await.unwrap();
		}
	}

	fn request(port: u16, path: &str) -> http::request::Builder {
		http::Request::builder().uri(format!("https://localhost:{port}{path}"))
	}

	#[tokio::test]
	async fn requests_share_a_connection_and_a_lost_one_is_made_again() {
		let (port, quic) = server();
		let page = request(port, "/watch?v=a")
			.header("cookie", "a=1")
			.header("accept-encoding", "gzip")
			.body(Bytes::new())
			.unwrap();
		let first = quic.send(&page).await.unwrap();
		assert_eq!(first.status, 200);
		assert_eq!(&first.body[..], b"/watch Some(\"a=1\") ");

		let audio = request(port, "/audio").method("POST").body(Bytes::from("wanted")).unwrap();
		let second = quic.send(&audio).await.unwrap();
		assert_eq!(&second.body[..], b"/audio None wanted");
		assert_eq!(first.headers["connection-id"], second.headers["connection-id"]);

		// As when the server closed it between two songs.
		let (sender, _) = quic.sender(page.uri()).await.unwrap();
		let hang_up = request(port, "/hang-up").body(Bytes::new()).unwrap();
		assert!(exchange(sender, &hang_up).await.is_err());
		assert_eq!(quic.send(&page).await.unwrap().status, 200);
	}

	#[tokio::test]
	async fn a_network_without_quic_is_found_out_once() {
		// Takes packets and never answers, as a firewall that drops them.
		let silent = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
		let (_, quic) = server();
		let port = silent.local_addr().unwrap().port();
		let page = request(port, "/").body(Bytes::new()).unwrap();
		assert!(quic.send(&page).await.is_none());
		let started = std::time::Instant::now();
		assert!(quic.send(&page).await.is_none());
		// Nor is the wait spent on another host, such as the one for the audio.
		let audio = http::Request::builder().uri(format!("https://127.0.0.1:{port}/"));
		assert!(quic.send(&audio.body(Bytes::new()).unwrap()).await.is_none());
		assert!(started.elapsed() < Duration::from_millis(100));
	}

	#[tokio::test]
	async fn one_silent_host_does_not_turn_off_a_network_that_works() {
		let silent = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
		let (port, quic) = server();
		let page = request(port, "/").body(Bytes::new()).unwrap();
		assert!(quic.send(&page).await.is_some());
		assert_eq!(quic.known.lock().await.ipv6, Some(false));
		let other = format!("https://127.0.0.1:{}/", silent.local_addr().unwrap().port());
		let other = http::Request::builder().uri(other).body(Bytes::new()).unwrap();
		assert!(quic.send(&other).await.is_none());
		assert!(quic.send(&page).await.is_some());
	}

	#[test]
	fn the_systems_trust_can_be_read() {
		assert!(Quic::new().is_ok());
	}
}
