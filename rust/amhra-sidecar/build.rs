//! With the `shared-onnxruntime` feature, sherpa-onnx is linked as shared libraries, which
//! its build script copies next to the binaries in `target/<profile>/`. Its
//! search path does not carry over to the binaries that depend on it, so they
//! are told here where to look: beside themselves, and one level up for the
//! examples.

fn main() {
	println!("cargo:rerun-if-changed=build.rs");
	let shared = std::env::var_os("CARGO_FEATURE_SHARED_ONNXRUNTIME").is_some();
	if !shared {
		return;
	}
	// `$ORIGIN` reaches the linker as written: cargo passes link args without a shell.
	let origin = match std::env::var("CARGO_CFG_TARGET_OS").as_deref() {
		Ok("macos") => "@loader_path",
		Ok("linux") => "$ORIGIN",
		_ => return,
	};
	println!("cargo:rustc-link-arg=-Wl,-rpath,{origin}");
	println!("cargo:rustc-link-arg=-Wl,-rpath,{origin}/..");
}
