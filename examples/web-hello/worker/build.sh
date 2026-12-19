#!/usr/bin/env bash
# Run from the repository root with a matching wasm-bindgen CLI on PATH.
set -euo pipefail
out=${1:-target/worker-demo}
CARGO_PROFILE_DEV_DEBUG=0 cargo build --target wasm32-unknown-unknown -p web-hello
wasm-bindgen --target web --out-dir "$out" "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/debug/web_hello.wasm"
cp crates/rune-text-fonts/assets/web/Inter-*.ttf "$out/"
cp crates/rune/src/platform/web/worker/{bootstrap,host,input,launch,protocol}.mjs "$out/"
cp examples/web-hello/worker/*.{html,mjs} "$out/"
