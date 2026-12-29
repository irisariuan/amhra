//! Runs YouTube's own player script for the one thing the page leaves to it.
//!
//! The audio address in a video's page has a value, `n`, that the player
//! rewrites before it asks. The audio host refuses the address as it stands in
//! the page (403). Rather than work out how, the player's script is loaded in
//! a small JavaScript engine and its own address reader is asked.
//!
//! The engine has no files, no network and no clock to wait on, and is stopped
//! when it takes too much memory or time.

use std::path::Path;
use std::time::{Duration, Instant};

use rquickjs::context::EvalOptions;
use rquickjs::{CatchResultExt, Context, Runtime};

/// Longest one run may take; about 0.4 s is normal.
const LIMIT: Duration = Duration::from_secs(15);
const MEMORY: usize = 256 << 20;
const ENGINE_STACK: usize = 4 << 20;

/// What the script expects of a page: it is all there, and does nothing.
const PAGE: &str = r#"
var window = globalThis, self = globalThis;
(() => {
	const nothing = new Proxy(function () {}, {
		get: (target, key) =>
			key === Symbol.toPrimitive ? () => ""
			: key === Symbol.iterator ? function* () {}
			: key === "length" ? 0
			: key === "prototype" ? target.prototype
			: nothing,
		apply: () => nothing,
		construct: () => ({}),
		set: () => true,
		has: () => true,
	});
	const origin = "https://www.youtube.com";
	globalThis.location = { href: origin + "/", hostname: "www.youtube.com", host: "www.youtube.com",
		protocol: "https:", origin, pathname: "/", search: "", hash: "" };
	globalThis.navigator = { userAgent: "", language: "en" };
	for (const name of ["document", "localStorage", "sessionStorage", "performance", "screen",
		"history", "XMLHttpRequest", "Element", "HTMLElement", "Event"]) globalThis[name] = nothing;
	for (const name of ["setTimeout", "clearTimeout", "setInterval", "clearInterval",
		"addEventListener", "removeEventListener", "postMessage"]) globalThis[name] = () => 0;
})();
"#;

/// The player's address reader is the class that can say what a query value is
/// and says something else for `n` than what the address holds. Its name
/// changes with every version, so it is known by what it does.
const ASK: &str = r#"(value) => {
	const address = "https://a.googlevideo.com/videoplayback?expire=1&sabr=1&n=" + encodeURIComponent(value);
	for (const name of Object.keys(_yt_player)) {
		try {
			const { get, set, clone } = _yt_player[name].prototype;
			if ([get, set, clone].some((part) => typeof part !== "function")) continue;
			const reader = new _yt_player[name](address, true);
			if (reader.get("expire") !== "1") continue;
			const answer = reader.get("n");
			if (typeof answer === "string" && answer && answer !== value) return answer;
		} catch {}
	}
	return "";
}"#;

/// What the player makes of `n`. `None` when this script has no answer.
pub(crate) async fn rewrite(script: String, n: String) -> Option<String> {
	let (sender, receiver) = tokio::sync::oneshot::channel();
	// Its own thread, as the script needs a deeper stack than the others have.
	std::thread::Builder::new()
		.stack_size(ENGINE_STACK * 2)
		.spawn(move || {
			let _ = sender.send(run(&script, &n));
		})
		.ok()?;
	receiver.await.ok()?.filter(|answer| !answer.is_empty())
}

fn run(script: &str, n: &str) -> Option<String> {
	let runtime = Runtime::new().ok()?;
	let started = Instant::now();
	runtime.set_interrupt_handler(Some(Box::new(move || started.elapsed() > LIMIT)));
	runtime.set_memory_limit(MEMORY);
	runtime.set_max_stack_size(ENGINE_STACK);
	Context::full(&runtime).ok()?.with(|js| {
		let mut sloppy = EvalOptions::default();
		sloppy.strict = false;
		js.eval::<(), _>(PAGE).catch(&js).ok()?;
		// An error late in the script leaves what came before it usable.
		let _ = js.eval_with_options::<(), _>(script, sloppy).catch(&js);
		let ask: rquickjs::Function = js.eval(ASK).catch(&js).ok()?;
		ask.call((n,)).catch(&js).ok()
	})
}

/// Which player a page uses: the version, and the path of its script.
pub(crate) fn player_in(page: &str) -> Option<(&str, &str)> {
	// Its style sheets are named in the same way.
	page.match_indices("\"/s/player/").find_map(|(at, _)| {
		let path = page[at + 1..].split('"').next()?;
		let version = path.split('/').nth(3)?;
		(path.ends_with("/base.js")
			&& !version.is_empty()
			&& version.bytes().all(|byte| byte.is_ascii_alphanumeric()))
		.then_some((version, path))
	})
}

/// The date a player script gives its version, which YouTube asks its player for.
pub(crate) fn timestamp(script: &str) -> Option<u64> {
	let (_, rest) = script.split_once("signatureTimestamp:")?;
	let digits = rest.split(|c: char| !c.is_ascii_digit()).next()?;
	digits.parse().ok()
}

/// The kept script of `version`, if there is one.
pub(crate) fn kept(dir: &Path, version: &str) -> Option<String> {
	std::fs::read_to_string(dir.join(format!("{version}.js"))).ok()
}

/// Keep `script`, and only it: YouTube has one version at a time. Failing
/// costs the next song a second download, no more.
pub(crate) fn keep(dir: &Path, version: &str, script: &str) {
	let file = dir.join(format!("{version}.js"));
	if crate::guest::write(&file, script.as_bytes()).is_err() {
		return;
	}
	for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
		if entry.path() != file && entry.path().extension().is_some_and(|kind| kind == "js") {
			let _ = std::fs::remove_file(entry.path());
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// Shaped like the player: a class known only by what it does, among others.
	const SCRIPT: &str = r#"var _yt_player={};(function(g){
		document.createElement("video").style.width; window.setTimeout(function(){}, 5);
		g.aa=function(){throw 1}; g.bb=function(a){this.a=a};
		g.bb.prototype.get=g.bb.prototype.set=g.bb.prototype.clone=function(){return "1"};
		g.cc=function(a){this.a=new Map(a.split("?")[1].split("&").map(function(p){return p.split("=")}))};
		g.cc.prototype.set=g.cc.prototype.clone=function(){};
		g.cc.prototype.get=function(k){var v=this.a.get(k);return k==="n"?v.split("").reverse().join(""):v};
	})(_yt_player);"#;

	#[tokio::test]
	async fn the_players_own_reader_is_found_and_asked() {
		// `bb` answers "1" to everything, which is another value than `n` too.
		let script = SCRIPT.replace("g.bb.prototype.get=", "g.bb.prototype.get=0,g.bb.prototype.xx=");
		assert_eq!(rewrite(script, "abc-_1".into()).await.as_deref(), Some("1_-cba"));
	}

	#[tokio::test]
	async fn a_script_without_one_and_a_broken_one_give_nothing() {
		assert_eq!(rewrite("var _yt_player={a:1}".into(), "abc".into()).await, None);
		assert_eq!(rewrite("not javascript (".into(), "abc".into()).await, None);
	}

	#[test]
	fn the_date_is_read_from_the_script() {
		assert_eq!(timestamp("a={signatureTimestamp:20802001,b:1}"), Some(20_802_001));
		assert_eq!(timestamp("a={}"), None);
	}

	#[test]
	fn the_player_is_read_from_the_page() {
		let page = r#""/s/player/e03ac44d/www-player.css",{"jsUrl":"/s/player/e03ac44d/player_es6.vflset/en_US/base.js","x":1}"#;
		assert_eq!(
			player_in(page),
			Some(("e03ac44d", "/s/player/e03ac44d/player_es6.vflset/en_US/base.js"))
		);
		assert_eq!(player_in(r#""/s/player/../../x/base.js""#), None);
		assert_eq!(player_in(r#""/s/player/e03ac44d/other.css""#), None);
	}
}
