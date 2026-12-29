//! Guest cookies: what YouTube gives a browser nobody has signed in to.
//!
//! They are kept between downloads, so that YouTube sees one returning visitor
//! rather than a new one for every song. YouTube hands them to a plain request
//! for its home page, the same ones a real browser gets, so no browser is
//! needed. One file for each way out, as a visitor who changes address from
//! one song to the next is the very thing to avoid.
//!
//! The files are in yt-dlp's own format (Netscape's), and it uses them too:
//! `lib/voice/guestCookies.ts` finds the same ones for the bot's own yt-dlp,
//! so [`path`] has to stay in step with it. Only a guest YouTube has answered
//! is kept, and one it refuses is dropped.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::proxy::Route;

/// How long YouTube lets them live, and so how long they are kept here.
const LIFETIME_SECS: u64 = 180 * 24 * 60 * 60;

/// Whether a refusal is about who is asking, not about the video.
pub(crate) fn is_refusal(reason: &str) -> bool {
	reason.contains("not a bot")
}

/// Where the guest for `route` is kept.
pub(crate) fn path(cache_dir: &Path, route: &Route) -> PathBuf {
	cache_dir.join("guests").join(format!("{:016x}.txt", fnv1a(&route.identity())))
}

fn fnv1a(text: &str) -> u64 {
	text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
		(hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
	})
}

fn now() -> u64 {
	SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_secs())
}

/// The `Cookie` header in a file, or `None` without a guest who is still good.
pub(crate) fn load(file: &Path) -> Option<String> {
	header(&std::fs::read_to_string(file).ok()?, now())
}

fn header(text: &str, now: u64) -> Option<String> {
	let cookies: Vec<String> = text
		.lines()
		.map(|line| line.strip_prefix("#HttpOnly_").unwrap_or(line))
		.filter(|line| !line.starts_with('#'))
		.filter_map(|line| {
			let fields: Vec<&str> = line.split('\t').collect();
			let [domain, _, _, _, expires, name, value] = fields[..] else { return None };
			// yt-dlp writes a cookie without an end as 0 or as nothing.
			let expires = expires.parse::<u64>().unwrap_or(0);
			(domain == ".youtube.com" && (expires == 0 || expires > now))
				.then(|| format!("{name}={value}"))
		})
		.collect();
	cookies.iter().any(|cookie| cookie.starts_with("VISITOR_INFO1_LIVE=")).then(|| cookies.join("; "))
}

/// The cookies worth keeping out of `Set-Cookie` headers, as `name=value`: who
/// the visitor is, not those that last only for this visit.
pub(crate) fn from_response<'a>(headers: impl Iterator<Item = &'a str>) -> Vec<String> {
	headers
		.filter_map(|header| header.split(';').next())
		.map(str::trim)
		.filter(|cookie| cookie.starts_with("VISITOR_") || cookie.starts_with("__Secure-"))
		.filter(|cookie| !cookie.ends_with('='))
		.map(str::to_owned)
		.collect()
}

/// Whether YouTube answered the `kept` cookies by naming another visitor.
pub(crate) fn replaced(kept: &str, new: &[String]) -> bool {
	new.iter()
		.filter(|cookie| cookie.starts_with("VISITOR_INFO1_LIVE="))
		.any(|cookie| !kept.split("; ").any(|old| old == cookie))
}

/// Keep a guest. Failing is no reason to fail a download: the next one is
/// just a new visitor again.
pub(crate) fn save(file: &Path, cookies: &[String]) {
	let expires = now() + LIFETIME_SECS;
	let lines: String = cookies
		.iter()
		.filter_map(|cookie| cookie.split_once('='))
		.map(|(name, value)| format!(".youtube.com\tTRUE\t/\tTRUE\t{expires}\t{name}\t{value}\n"))
		.collect();
	let _ = write(file, format!("# Netscape HTTP Cookie File\n\n{lines}").as_bytes());
}

/// Written aside and renamed, as another download may be reading it.
pub(crate) fn write(file: &Path, contents: &[u8]) -> std::io::Result<()> {
	if let Some(dir) = file.parent() {
		std::fs::create_dir_all(dir)?;
	}
	let aside = file.with_extension(format!("{}.tmp", unique()));
	std::fs::write(&aside, contents)?;
	std::fs::rename(&aside, file)
}

pub(crate) fn drop_guest(file: &Path) {
	let _ = std::fs::remove_file(file);
}

fn unique() -> String {
	static NEXT: AtomicU64 = AtomicU64::new(0);
	format!("{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))
}

/// A copy of a guest for one run of yt-dlp, which writes to the file it is
/// given as it exits. Removed when this is dropped.
pub(crate) struct Borrowed {
	file: Option<PathBuf>,
	copy: PathBuf,
	/// There was one to copy; otherwise yt-dlp starts as a new visitor.
	pub(crate) known: bool,
}

impl Borrowed {
	pub(crate) fn new(file: PathBuf) -> Self {
		let copy = std::env::temp_dir().join(format!("amhra-guest-{}-{}.txt", unique(), now()));
		let known = load(&file).is_some() && std::fs::copy(&file, &copy).is_ok();
		Self { file: Some(file), copy, known }
	}

	// Only yt-dlp gets the account session. It rewrites its jar on exit, so
	// give it a private disposable copy with no guest file to update.
	pub(crate) fn account(route: &Route, source: &Path) -> std::io::Result<Option<Self>> {
		if source.as_os_str().is_empty() || route.identity() != "direct" {
			return Ok(None);
		}
		let mut input = std::fs::File::open(source)?;
		let copy = std::env::temp_dir().join(format!("amhra-session-{}-{}.txt", unique(), now()));
		let mut options = std::fs::OpenOptions::new();
		#[cfg(unix)]
		{
			use std::os::unix::fs::OpenOptionsExt;
			options.mode(0o600);
		}
		let mut output = options.write(true).create_new(true).open(&copy)?;
		let session = Self { file: None, copy, known: false };
		std::io::copy(&mut input, &mut output)?;
		Ok(Some(session))
	}

	pub(crate) fn is_account(&self) -> bool {
		self.file.is_none()
	}

	/// For yt-dlp's `--cookies`.
	pub(crate) fn copy(&self) -> &Path {
		&self.copy
	}

	/// YouTube answered: keep what yt-dlp has now.
	pub(crate) fn keep(&self) {
		if let Some(file) = &self.file
			&& load(&self.copy).is_some()
			&& let Ok(contents) = std::fs::read(&self.copy)
		{
			let _ = write(file, &contents);
		}
	}

	/// YouTube refused it.
	pub(crate) fn forget(&self) {
		if let Some(file) = &self.file {
			drop_guest(file);
		}
	}
}

impl Drop for Borrowed {
	fn drop(&mut self) {
		let _ = std::fs::remove_file(&self.copy);
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::proxy::tests::list;

	/// The same names as in `test/guestCookies.test.ts`.
	#[test]
	fn each_way_out_has_a_file_of_its_own() {
		let names: Vec<_> = list("direct,http://user:a@h.example:8080,socks5h://[::1]")
			.iter()
			.map(|route| path(Path::new(""), route).display().to_string())
			.collect();
		assert_eq!(names, NAMES);
		let other_password = &list("http://user:b@h.example:8080")[0];
		assert_eq!(path(Path::new(""), other_password).display().to_string(), NAMES[1]);
		assert_eq!(path(Path::new(""), &Route::direct()).display().to_string(), NAMES[0]);
	}
	const NAMES: [&str; 3] = [
		"guests/1ef2d34570fda3fc.txt",
		"guests/ab93126791cae70a.txt",
		"guests/06966b20594129b1.txt",
	];

	#[test]
	fn what_is_saved_is_read_back() {
		let dir = std::env::temp_dir().join(format!("amhra-guest-test-{}", unique()));
		let file = dir.join("guests").join("a.txt");
		assert_eq!(load(&file), None);
		let cookies = from_response(
			[
				"GPS=1; Path=/; Max-Age=1800",
				"VISITOR_INFO1_LIVE=abc-DEF; Domain=.youtube.com; HttpOnly",
				"__Secure-YEC=; Domain=.youtube.com",
				"__Secure-YNID=x=y%3D; Path=/",
			]
			.into_iter(),
		);
		assert_eq!(cookies, ["VISITOR_INFO1_LIVE=abc-DEF", "__Secure-YNID=x=y%3D"]);
		save(&file, &cookies);
		assert_eq!(load(&file).unwrap(), "VISITOR_INFO1_LIVE=abc-DEF; __Secure-YNID=x=y%3D");

		let borrowed = Borrowed::new(file.clone());
		assert!(borrowed.known);
		borrowed.forget();
		assert!(!file.exists());
		borrowed.keep();
		assert!(load(&file).is_some());
		let copy = borrowed.copy().to_owned();
		drop(borrowed);
		assert!(!copy.exists());
		std::fs::remove_dir_all(dir).ok();
	}

	#[test]
	fn account_copy_is_private_and_only_used_directly() {
		let file = std::env::temp_dir().join(format!("amhra-test-{}", unique()));
		std::fs::write(&file, "original").unwrap();
		let routes = list("direct,http://localhost:8080");
		assert!(Borrowed::account(&routes[1], &file).unwrap().is_none());
		let session = Borrowed::account(&routes[0], &file).unwrap().unwrap();
		let copy = session.copy().to_owned();
		assert_eq!(std::fs::read_to_string(&copy).unwrap(), "original");
		#[cfg(unix)]
		{
			use std::os::unix::fs::PermissionsExt;
			assert_eq!(copy.metadata().unwrap().permissions().mode() & 0o077, 0);
		}
		std::fs::write(&copy, "changed").unwrap();
		session.keep();
		session.forget();
		drop(session);
		assert!(!copy.exists());
		assert_eq!(std::fs::read_to_string(&file).unwrap(), "original");
		std::fs::remove_file(file).unwrap();
	}

	#[test]
	fn youtube_may_name_another_visitor() {
		let kept = "A=1; VISITOR_INFO1_LIVE=x";
		assert!(!replaced(kept, &[]));
		assert!(!replaced(kept, &["VISITOR_INFO1_LIVE=x".to_owned(), "__Secure-YNID=2".to_owned()]));
		assert!(replaced(kept, &["VISITOR_INFO1_LIVE=y".to_owned()]));
	}

	#[test]
	fn an_expired_guest_or_another_site_counts_as_none() {
		let line = |domain: &str, expires: u64| {
			format!("# Netscape\n#HttpOnly_{domain}\tTRUE\t/\tTRUE\t{expires}\tVISITOR_INFO1_LIVE\tx\n")
		};
		assert!(header(&line(".youtube.com", 200), 100).is_some());
		assert!(header(&line(".youtube.com", 0), 100).is_some());
		assert_eq!(header(&line(".youtube.com", 50), 100), None);
		assert_eq!(header(&line(".google.com", 200), 100), None);
		assert_eq!(header("", 100), None);
	}
}
