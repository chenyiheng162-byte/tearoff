#!/bin/sh
# Builds the CLI and the browser module from the same Rust source.
set -e
cd "$(dirname "$0")/../core"
cargo build --release --locked -j 4
cargo build --release --locked -j 4 --lib --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/tearoff_core.wasm ../web/tearoff.wasm
node ../scripts/scrub-paths.mjs ../web/tearoff.wasm
echo CORE_OK
