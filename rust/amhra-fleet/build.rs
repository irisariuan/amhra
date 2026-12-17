//! amhra-fleet links the amhra-sidecar library, so with the sidecar's
//! `shared-onnxruntime` feature it links the sherpa-onnx shared libraries too,
//! even though it never calls them. Those sit beside the binaries in
//! `target/<profile>/`, and the sidecar's own build script only tells its own
//! binaries where to look, so this binary is told the same: beside itself.
//! Without it macOS stops at start with "no LC_RPATH's found". An unused
//! search path costs nothing when the libraries are linked statically.

fn main() {
	println!("cargo:rerun-if-changed=build.rs");
	// `$ORIGIN` reaches the linker as written: cargo passes link args without a shell.
	let origin = match std::env::var("CARGO_CFG_TARGET_OS").as_deref() {
		Ok("macos") => "@loader_path",
		Ok("linux") => "$ORIGIN",
		_ => return,
	};
	println!("cargo:rustc-link-arg-bins=-Wl,-rpath,{origin}");
}
