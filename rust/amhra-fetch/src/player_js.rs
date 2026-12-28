//! Resolve player challenges with the local yt-dlp-ejs JavaScript distribution.
//! Only the public player and challenge strings go to the Deno sandbox.
use serde::Deserialize;
use serde_json::{Value, json};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command};
use url::Url;

pub(crate) struct Player {
	pub timestamp: u64,
	pub visitor_id: Option<String>,
	source: String,
}

fn player_path(page: &str) -> Option<String> {
	["\"jsUrl\":", "\"PLAYER_JS_URL\":"]
		.into_iter()
		.find_map(|key| {
			let data = page.split_once(key)?.1;
			let path = String::deserialize(&mut serde_json::Deserializer::from_str(data)).ok()?;
			(path.starts_with("/s/player/") && path.ends_with("/base.js")).then_some(path)
		})
}

impl Player {
	pub async fn load(
		client: &reqwest::Client,
		watch: reqwest::RequestBuilder,
	) -> Result<Self, &'static str> {
		let page = watch
		.send()
		.await
		.and_then(|r| r.error_for_status())
		.map_err(|_| "cannot load watch page")?
		.text()
		.await
		.map_err(|_| "invalid watch page")?;
		let visitor_id = crate::innertube::scrape_visitor_data(&page);
		let path = player_path(&page).ok_or("missing player script URL")?;
		let source = client
			.get(format!("https://www.youtube.com{path}"))
			.send()
			.await
			.and_then(|r| r.error_for_status())
			.map_err(|_| "cannot load player script")?
			.text()
			.await
			.map_err(|_| "invalid player script")?;
		let timestamp = ["signatureTimestamp:", "sts:"]
			.into_iter()
			.find_map(|key| {
				source.split(key).skip(1).find_map(|s| {
					let digits = s.trim_start().split(|c: char| !c.is_ascii_digit()).next()?;
					(5..=8)
						.contains(&digits.len())
						.then(|| digits.parse().ok())
						.flatten()
				})
			})
			.ok_or("missing player timestamp")?;
		Ok(Self {
			timestamp,
			source,
			visitor_id,
		})
	}

	pub async fn resolve(&self, raw: &Value) -> Result<String, &'static str> {
		self.resolve_with(raw, solve).await
	}

	async fn resolve_with<F: Future<Output = Result<Value, &'static str>>>(
		&self,
		raw: &Value,
		run: impl FnOnce(Value) -> F,
	) -> Result<String, &'static str> {
		let mut sig = None;
		let mut target = "signature".to_owned();
		let url = if let Some(url) = raw["url"].as_str() {
			url.to_owned()
		} else {
			let cipher = raw["signatureCipher"]
				.as_str()
				.or(raw["cipher"].as_str())
				.ok_or("missing media URL")?;
			let mut url = None;
			for (key, value) in url::form_urlencoded::parse(cipher.as_bytes()) {
				match key.as_ref() {
					"url" => url = Some(value.into_owned()),
					"s" => sig = Some(value.into_owned()),
					"sp" => target = value.into_owned(),
					_ => {}
				}
			}
			url.ok_or("missing cipher URL")?
		};
		let mut parsed = Url::parse(&url).map_err(|_| "invalid media URL")?;
		if parsed.scheme() != "https"
			|| !parsed
				.host_str()
				.is_some_and(|h| h.ends_with(".googlevideo.com"))
		{
			return Err("unexpected media host");
		}
		let n = parsed
			.query_pairs()
			.find(|(k, _)| k == "n")
			.map(|(_, v)| v.into_owned());
		let mut jobs = Vec::new();
		if let Some(s) = &sig {
			jobs.push(("sig", s, target.as_str()));
		}
		if let Some(n) = &n {
			jobs.push(("n", n, "n"));
		}
		if jobs.is_empty() {
			return Ok(url);
		}
		let requests: Vec<_> = jobs
			.iter()
			.map(|(kind, input, _)| json!({"type":kind,"challenges":[input]}))
			.collect();
		let result = run(json!({"type":"player","player":self.source,"requests":requests})).await?;
		for (i, (_, input, key)) in jobs.into_iter().enumerate() {
			let value = result["responses"][i]["data"][input.as_str()]
				.as_str()
				.filter(|v| !v.is_empty())
				.ok_or("EJS did not resolve the player challenge")?;

			let pairs: Vec<_> = parsed
				.query_pairs()
				.into_owned()
				.filter(|(k, _)| k != key)
				.collect();
			parsed
				.query_pairs_mut()
				.clear()
				.extend_pairs(pairs)
				.append_pair(key, value);
		}
		Ok(parsed.into())
	}
}

fn solver_dir() -> Option<PathBuf> {
	if let Some(dir) = std::env::var_os("YOUTUBE_EJS_DIR").filter(|d| !d.is_empty()) {
		return Some(dir.into());
	}
	let bin = PathBuf::from(crate::ytdlp::ytdlp_command());
	let bin = if bin.is_absolute() {
		bin
	} else {
		std::env::split_paths(&std::env::var_os("PATH")?)
			.map(|dir| dir.join(&bin))
			.find(|p| p.is_file())?
	}
	.canonicalize()
	.ok()?;
	let lib = bin.parent()?.parent()?.join("lib");
	std::fs::read_dir(lib)
		.ok()?
		.flatten()
		.map(|entry| entry.path().join("site-packages/yt_dlp_ejs/yt/solver"))
		.find(|dir| dir.join("core.min.js").is_file())
}

async fn solve(input: Value) -> Result<Value, &'static str> {
	let dir = solver_dir()
		.ok_or("set YOUTUBE_EJS_DIR to the installed yt_dlp_ejs/yt/solver directory")?;
	let read =
		|name| std::fs::read_to_string(dir.join(name)).map_err(|_| "cannot read local EJS scripts");
	let script = format!(
		"{}\nfunction require(name) {{return (lib.lib ?? lib)[name];}}\n{}\nconsole.log(JSON.stringify(jsc.default({input})));",
		read("lib.min.js")?,
		read("core.min.js")?
	);
	let runtimes = std::env::var("YTDLP_JS_RUNTIMES").unwrap_or_default();
	let deno = runtimes
		.lines()
		.find_map(|line| line.strip_prefix("deno:"))
		.unwrap_or("deno");
	let mut child = Command::new(deno)
		.env_clear()
		.env("PATH", std::env::var_os("PATH").unwrap_or_default())
		.args([
			"run",
			"--no-config",
			"--no-prompt",
			"--no-npm",
			"--cached-only",
			"-",
		])
		.kill_on_drop(true)
		.stdin(Stdio::piped())
		.stdout(Stdio::piped())
		.stderr(Stdio::null())
		.spawn()
		.map_err(|_| "cannot start Deno")?;
	tokio::time::timeout(Duration::from_secs(12), async move {
		child
			.stdin
			.take()
			.unwrap()
			.write_all(script.as_bytes())
			.await
			.map_err(|_| "cannot write Deno input")?;
		let output = child.wait_with_output().await.map_err(|_| "Deno failed")?;
		if !output.status.success() {
			return Err("Deno failed running EJS");
		}
		serde_json::from_slice(&output.stdout).map_err(|_| "invalid EJS response")
	})
	.await
	.map_err(|_| "EJS timed out")?
}

#[cfg(test)]
mod tests {
	use super::*;

	fn fixture() -> Player {
		Player { timestamp: 12345, source: "test player".into(), visitor_id: Some("private".into()) }
	}

	#[test]
	fn player_source_is_a_youtube_player_path() {
		assert_eq!(player_path(r#"{"jsUrl":"\/s\/player\/abc\/en_US\/base.js"}"#).as_deref(),
			Some("/s/player/abc/en_US/base.js"));
		assert!(player_path(r#"{"jsUrl":"https://other.invalid/base.js"}"#).is_none());
	}

	#[tokio::test]
	async fn resolves_both_challenges_together_and_preserves_other_parameters() {
		let raw = json!({"signatureCipher":"url=https%3A%2F%2Fx.googlevideo.com%2Fv%3Fn%3Dabc%26id%3D12&sp=sig&s=xyz"});
		let url = fixture().resolve_with(&raw, |input| async move {
			assert_eq!(input, json!({
				"type":"player","player":"test player",
				"requests":[{"type":"sig","challenges":["xyz"]},{"type":"n","challenges":["abc"]}]
			}));
			Ok(json!({"responses":[{"data":{"xyz":"new+sig"}},{"data":{"abc":"new-n"}}]}))
		}).await.unwrap();
		assert_eq!(url, "https://x.googlevideo.com/v?id=12&sig=new%2Bsig&n=new-n");
	}

	#[tokio::test]
	async fn missing_answers_and_unexpected_origins_are_rejected() {
		let bad = json!({"url":"https://other.invalid/video?n=xyz"});
		assert!(fixture().resolve(&bad).await.is_err());
		let raw = json!({"url":"https://v.googlevideo.com/video?n=xyz"});
		assert!(fixture().resolve_with(&raw, |_| async { Ok(json!({"responses":[]})) }).await.is_err());
	}
}
