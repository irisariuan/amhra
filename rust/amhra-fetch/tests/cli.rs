use std::process::Command;

#[test]
fn leading_dash_is_part_of_the_video_id() {
	let dir = std::env::temp_dir().join(format!("amhra-cli-{}", std::process::id()));
	std::fs::create_dir_all(&dir).unwrap();
	let id = "-ZA9EqbHzbE";
	// A local cache hit exercises parsing and lookup without contacting YouTube.
	std::fs::write(dir.join(format!("{id}.music")), [0u8; 4096]).unwrap();
	let output = Command::new(env!("CARGO_BIN_EXE_amhra-fetch"))
		.args([id, "--cache-dir"])
		.arg(&dir)
		.args(["--quiet", "--no-fallback"])
		.output().unwrap();
	std::fs::remove_dir_all(dir).unwrap();
	assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
	let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
	assert_eq!(result["videoId"], id);
	assert_eq!(result["source"], "cache");
}

#[test]
fn rejects_unknown_flags() {
	let output = Command::new(env!("CARGO_BIN_EXE_amhra-fetch"))
		.args(["-ZA9EqbHzbE", "--typo"])
		.output().unwrap();
	assert_eq!(output.status.code(), Some(2));
	assert!(String::from_utf8_lossy(&output.stderr).contains("unknown option: --typo"));
}
