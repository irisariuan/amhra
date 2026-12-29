//! The ways out to YouTube, from `YOUTUBE_PROXIES`.
//!
//! YouTube refuses some server addresses whichever client asks, and then only
//! another outgoing address helps. The variable lists proxies, separated by
//! commas or spaces, tried in that order; `direct` in the list stands for this
//! machine's own address. Unset, there is only the direct way.
//!
//! An environment variable rather than a flag: the addresses usually hold
//! logins, and anyone on the machine can read a process's arguments. The bot
//! sets it for each download, and sends the sidecars the list as a command, as
//! it can change on the dashboard. `lib/voice/youtubeProxy.ts` reads the same
//! list for the bot's own yt-dlp.

use std::time::Duration;

const VARIABLE: &str = "YOUTUBE_PROXIES";
/// The schemes both reqwest and yt-dlp take, and their usual ports.
const SCHEMES: [(&str, u16); 4] =
	[("http", 80), ("https", 443), ("socks5", 1080), ("socks5h", 1080)];
/// How long a proxy may take to accept a connection before it is passed over.
/// Without this check a dead one costs every client profile its own timeout.
const REACH_TIMEOUT: Duration = Duration::from_secs(3);

/// Says which entry is wrong, not what it holds: it may hold a login.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error(
	"entry {0} of YOUTUBE_PROXIES is not a proxy address: use http://, https://, socks5:// or socks5h:// with a host and port, or the word direct"
)]
pub struct BadProxy(usize);

/// One way out to YouTube.
#[derive(Clone, PartialEq, Eq)]
pub struct Route {
	/// For errors: `proxy 2`, by its place in the list. `None` with no list.
	label: Option<String>,
	/// `None` is a direct connection.
	proxy: Option<reqwest::Url>,
}

/// The routes to try, in order; never empty.
///
/// A bad entry is an error rather than skipped, so that a typing mistake does
/// not quietly send traffic another way.
pub fn routes() -> Result<Vec<Route>, BadProxy> {
	parse(&std::env::var(VARIABLE).unwrap_or_default())
}

/// The same for a list that came another way than the environment.
pub(crate) fn parse(list: &str) -> Result<Vec<Route>, BadProxy> {
	let routes = list
		.split(|c: char| c == ',' || c.is_whitespace())
		.filter(|entry| !entry.is_empty())
		.enumerate()
		.map(|(index, entry)| {
			let place = index + 1;
			if entry.eq_ignore_ascii_case("direct") {
				return Ok(Route { label: Some("direct".to_owned()), proxy: None });
			}
			let url = reqwest::Url::parse(entry)
				.ok()
				.filter(|url| url.has_host() && SCHEMES.iter().any(|(name, _)| *name == url.scheme()))
				.ok_or(BadProxy(place))?;
			Ok(Route { label: Some(format!("proxy {place}")), proxy: Some(url) })
		})
		.collect::<Result<Vec<_>, _>>()?;
	Ok(if routes.is_empty() { vec![Route::direct()] } else { routes })
}

impl Route {
	/// A direct connection, with no list set.
	pub const fn direct() -> Self {
		Self { label: None, proxy: None }
	}

	/// `reason`, saying which route it came from when there is a list.
	pub(crate) fn explain(&self, reason: &str) -> String {
		match &self.label {
			Some(label) => format!("[{label}] {}", self.hide_login(reason)),
			None => reason.to_owned(),
		}
	}

	/// Whether requests leave without any proxy. One set for the whole system
	/// counts: it may be the only way out, or there to be used.
	pub(crate) fn is_direct(&self) -> bool {
		const NAMES: [&str; 4] = ["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"];
		self.proxy.is_none()
			&& NAMES.iter().all(|name| std::env::var(name).unwrap_or_default().is_empty())
	}

	/// Send `builder`'s requests this way.
	pub(crate) fn apply(
		&self,
		builder: reqwest::ClientBuilder,
	) -> reqwest::Result<reqwest::ClientBuilder> {
		Ok(match &self.proxy {
			Some(url) => builder.proxy(reqwest::Proxy::all(url.clone())?),
			None => builder,
		})
	}

	/// Tells apart ways out that YouTube may see as different addresses. With
	/// the username, as many providers pick the address by it.
	pub(crate) fn identity(&self) -> String {
		let Some(url) = &self.proxy else { return "direct".to_owned() };
		let port = url.port().or_else(|| default_port(url)).unwrap_or_default();
		let host = url.host_str().unwrap_or_default();
		format!("{}://{}@{host}:{port}", url.scheme(), url.username())
	}

	/// Whether the proxy accepts connections at all.
	pub(crate) async fn reachable(&self) -> bool {
		let Some(url) = &self.proxy else { return true };
		let (Some(host), Some(port)) = (url.host_str(), url.port().or_else(|| default_port(url)))
		else {
			return false;
		};
		// An IPv6 host is written in brackets, which only a URL wants.
		let host = host.trim_start_matches('[').trim_end_matches(']');
		let connect = tokio::net::TcpStream::connect((host, port));
		matches!(tokio::time::timeout(REACH_TIMEOUT, connect).await, Ok(Ok(_)))
	}

	/// The variables that make yt-dlp go this way. `no_proxy` is cleared so an
	/// exception meant for other programs cannot send YouTube around it.
	pub(crate) fn ytdlp_env(&self) -> Vec<(&'static str, &str)> {
		let Some(url) = &self.proxy else { return Vec::new() };
		vec![
			("http_proxy", url.as_str()),
			("https_proxy", url.as_str()),
			("all_proxy", url.as_str()),
			("no_proxy", ""),
			("NO_PROXY", ""),
		]
	}

	/// `text` without this proxy's login, should an error quote its address.
	pub(crate) fn hide_login(&self, text: &str) -> String {
		let Some(url) = &self.proxy else { return text.to_owned() };
		let login = match (url.username(), url.password()) {
			("", None) => return text.to_owned(),
			(user, Some(password)) => format!("{user}:{password}@"),
			(user, None) => format!("{user}@"),
		};
		text.replace(&login, "***@")
	}
}

fn default_port(url: &reqwest::Url) -> Option<u16> {
	SCHEMES.iter().find(|(name, _)| *name == url.scheme()).map(|(_, port)| *port)
}

/// Not derived: an address can hold a login, and this ends up in logs.
impl std::fmt::Debug for Route {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.write_str(self.label.as_deref().unwrap_or("direct"))
	}
}

#[cfg(test)]
pub(crate) mod tests {
	use super::*;

	pub(crate) fn list(text: &str) -> Vec<Route> {
		parse(text).expect("a valid list")
	}

	#[test]
	fn the_list_keeps_its_order_and_may_name_the_direct_way() {
		let routes =
			list("http://a.example:8080, socks5://u:p@b.example\nDirect,,https://c.example:444");
		let hosts: Vec<_> =
			routes.iter().map(|route| route.proxy.as_ref().and_then(|url| url.host_str())).collect();
		assert_eq!(hosts, [Some("a.example"), Some("b.example"), None, Some("c.example")]);
		assert_eq!(routes[3].explain("no"), "[proxy 4] no");
		assert_eq!(routes[2].explain("no"), "[direct] no");

		assert_eq!(list(" "), [Route::direct()]);
		assert_eq!(Route::direct().explain("no"), "no");
	}

	#[test]
	fn a_bad_entry_is_named_by_its_place_and_not_quoted() {
		for bad in ["user:secret@b.example:80", "ftp://b.example", "http://", "b.example:80"] {
			let error = parse(&format!("http://a.example:80,{bad}")).unwrap_err();
			assert_eq!(error, BadProxy(2), "{bad}");
			assert!(!error.to_string().contains("secret"));
		}
	}

	#[test]
	fn the_login_is_hidden() {
		let route = &list("http://user:p%40ss@a.example:8080")[0];
		let quoted = "cannot use http://user:p%40ss@a.example:8080/";
		assert_eq!(route.hide_login(quoted), "cannot use http://***@a.example:8080/");
		assert!(!format!("{route:?}").contains("user"));
	}
}
