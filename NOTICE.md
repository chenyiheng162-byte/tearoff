# Third-party code in the committed builds

`web/bundle.js` (minified, licence comments stripped) contains code from these MIT-licensed packages and
their dependencies: viem, ox, abitype, @noble/curves, @noble/hashes, @scure/bip32, isows, @noir-wallet/sdk.
Their licence texts are in the packages installed by `npm ci`.

`web/tearoff.wasm` is built from `core/` and the Rust crates pinned in `core/Cargo.lock`, among them the
Zcash crates `orchard`, `zcash_primitives`, `zcash_note_encryption`, `zcash_protocol` and `zcash_address`
(MIT or Apache-2.0).
