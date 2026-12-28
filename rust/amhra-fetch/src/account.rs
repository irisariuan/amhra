//! A read-only YouTube session. Never put these headers on the shared HTTP
//! client: the same client also downloads media from other origins.
use crate::proxy::Route;
use reqwest::header::{AUTHORIZATION, COOKIE, HeaderValue};
use sha1::{Digest, Sha1};
use std::time::{SystemTime, UNIX_EPOCH};

const ORIGIN: &str = "https://www.youtube.com";

pub(crate) struct BrowserSession {
	cookies: HeaderValue,
	ids: Vec<(&'static str, String)>,
}

fn now() -> u64 {
	SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.unwrap_or_default()
		.as_secs()
}

pub(crate) fn configured(route: &Route) -> bool {
	route.identity() == "direct"
		&& std::env::var_os("YOUTUBE_COOKIES_FILE").is_some_and(|s| !s.is_empty())
}

impl BrowserSession {
	pub(crate) fn load() -> Result<Self, &'static str> {
		let file = std::env::var_os("YOUTUBE_COOKIES_FILE").unwrap_or_default();
		let text = std::fs::read_to_string(file).map_err(|_| "cannot read YOUTUBE_COOKIES_FILE")?;
		Self::parse(&text, now())
	}

	fn parse(text: &str, time: u64) -> Result<Self, &'static str> {
		let mut pairs = Vec::new();
		for line in text.lines() {
			let line = line.strip_prefix("#HttpOnly_").unwrap_or(line);
			let fields: Vec<_> = line.split('\t').collect();
			let [domain, subdomains, "/", _, expires, name, value] = fields[..] else {
				continue;
			};
			let matches = match domain {
				".youtube.com" | "youtube.com" => subdomains == "TRUE",
				"www.youtube.com" | ".www.youtube.com" => true,
				_ => false,
			};
			if !matches || name.is_empty() || value.is_empty() || value.contains(';') {
				continue;
			}
			if !expires.is_empty() && !matches!(expires.parse::<u64>(), Ok(t) if t == 0 || t > time)
			{
				continue;
			}
			pairs.push((name, value));
		}
		let get = |key| pairs.iter().find(|(name, _)| *name == key).map(|(_, v)| *v);
		let third = get("__Secure-3PAPISID");
		let ids: Vec<_> = [
			("SAPISIDHASH", get("SAPISID").or(third)),
			("SAPISID1PHASH", get("__Secure-1PAPISID")),
			("SAPISID3PHASH", third),
		]
		.into_iter()
		.filter_map(|(scheme, v)| v.map(|id| (scheme, id.to_owned())))
		.collect();
		if ids.is_empty() {
			// A signed-out export must not forward unrelated or stale login cookies.
			pairs.retain(|(name, _)| matches!(*name,
				"VISITOR_INFO1_LIVE" | "VISITOR_PRIVACY_METADATA" | "YSC" | "PREF" | "CONSENT" | "SOCS"
			));
			if pairs.is_empty() {
				return Err("no active YouTube session cookies in YOUTUBE_COOKIES_FILE");
			}
		}
		let header = pairs
			.iter()
			.map(|(k, v)| format!("{k}={v}"))
			.collect::<Vec<_>>()
			.join("; ");
		let mut cookies = HeaderValue::from_str(&header).map_err(|_| "invalid YouTube cookies")?;
		cookies.set_sensitive(true);
		Ok(Self { cookies, ids })
	}

	pub(crate) fn watch(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
		req.header(COOKIE, self.cookies.clone())
	}

	pub(crate) fn attach(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
		if self.ids.is_empty() {
			self.watch(req)
		} else {
			self.signed(req, now())
		}
	}

	fn signed(&self, req: reqwest::RequestBuilder, time: u64) -> reqwest::RequestBuilder {
		let auth = self
			.ids
			.iter()
			.map(|(scheme, id)| {
				let digest = Sha1::digest(format!("{time} {id} {ORIGIN}"));
				format!("{scheme} {time}_{digest:x}")
			})
			.collect::<Vec<_>>()
			.join(" ");
		let mut auth = HeaderValue::from_str(&auth).expect("ASCII authorization");
		auth.set_sensitive(true);
		req.header(COOKIE, self.cookies.clone())
			.header(AUTHORIZATION, auth)
			.header("Origin", ORIGIN)
			.header("X-Origin", ORIGIN)
			.header("X-Goog-AuthUser", "0")
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn signs_only_player_requests_with_live_youtube_cookies() {
		let session = BrowserSession::parse(concat!(
			"#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tSAPISID\tabc\n",
			"www.youtube.com\tFALSE\t/\tTRUE\t200\tSID\tkept\n",
			".youtube.com\tTRUE\t/\tTRUE\t99\texpired\tbad\n",
			".youtube.com\tTRUE\t/other\tTRUE\t0\tpath\tbad\n",
			".google.com\tTRUE\t/\tTRUE\t0\tother\tbad\n",
			".youtube.com.invalid\tTRUE\t/\tTRUE\t0\tother\tbad\n",
		), 100).unwrap();
		let _ = rustls::crypto::ring::default_provider().install_default();
		let client = reqwest::Client::new();
		let watch = session.watch(client.get("https://www.youtube.com/watch")).build().unwrap();
		assert_eq!(watch.headers()[COOKIE], "SAPISID=abc; SID=kept");
		assert!(watch.headers()[COOKIE].is_sensitive());
		assert!(!watch.headers().contains_key(AUTHORIZATION));
		let req = session.signed(client.post("https://www.youtube.com/youtubei/v1/player"), 100)
			.build().unwrap();
		assert_eq!(req.headers()[AUTHORIZATION], "SAPISIDHASH 100_c660ced9cb13be6a470a4faa79562946ce6f966b");
		assert!(req.headers()[AUTHORIZATION].is_sensitive());
		let media = client.get("https://example.googlevideo.com/video").build().unwrap();
		assert!(!media.headers().contains_key(COOKIE));
		assert!(!media.headers().contains_key(AUTHORIZATION));
	}

	#[test]
	fn signed_out_export_stays_anonymous_on_watch_and_player_requests() {
		let session = BrowserSession::parse(concat!(
			".youtube.com\tTRUE\t/\tTRUE\t0\tVISITOR_INFO1_LIVE\tguest\n",
			".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tstale\n",
			".youtube.com\tTRUE\t/\tTRUE\t0\tPREF\thl=en\n",
			".youtube.com\tTRUE\t/\tTRUE\t99\tSAPISID\texpired\n",
		), 100).unwrap();
		let _ = rustls::crypto::ring::default_provider().install_default();
		let client = reqwest::Client::new();
		let watch = session.watch(client.get("https://www.youtube.com/watch")).build().unwrap();
		let player = session.attach(client.post("https://www.youtube.com/youtubei/v1/player")).build().unwrap();
		for req in [watch, player] {
			assert_eq!(req.headers()[COOKIE], "VISITOR_INFO1_LIVE=guest; PREF=hl=en");
			assert!(req.headers()[COOKIE].is_sensitive());
			assert!(!req.headers().contains_key(AUTHORIZATION));
			assert!(!req.headers().contains_key("X-Goog-AuthUser"));
		}
	}

	#[test]
	fn rejects_expired_and_accepts_third_party_session_ids() {
		assert!(BrowserSession::parse(".youtube.com\tTRUE\t/\tTRUE\t99\tSAPISID\told", 100).is_err());
		let third = BrowserSession::parse(".youtube.com\tTRUE\t/\tTRUE\t0\t__Secure-3PAPISID\tx", 100).unwrap();
		assert_eq!(third.ids.len(), 2);
	}
}
