#!/usr/bin/env bash
set -euo pipefail

# rust-cache can restore Cargo's build-script output and an empty lib/
# directory. sherpa-onnx-sys treats that directory alone as a cache hit.
# Discard both signals together so Cargo runs the prebuilt installer again.
prebuilt="${CARGO_TARGET_DIR:-rust/target}/sherpa-onnx-prebuilt"
if [[ -d "$prebuilt" ]]; then
  mv "$prebuilt" "$(mktemp -d "$RUNNER_TEMP/sherpa.XXXXXXXX")/"
fi
cargo clean --manifest-path rust/Cargo.toml --locked -p sherpa-onnx-sys
