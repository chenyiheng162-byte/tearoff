# Third-party code in the committed builds

`web/bundle.js` (minified, licence comments stripped) contains code from these MIT-licensed packages and
their dependencies: viem, ox, abitype, @noble/curves, @noble/hashes, @scure/bip32, isows, @noir-wallet/sdk.
Their licence texts are in the packages installed by `npm ci`.

`web/practice.bundle.js` (minified, loaded only when the practice copy is started) also contains the @ethereumjs packages
`evm`, `statemanager`, `common` and `util` under the Mozilla Public License 2.0, unmodified. Their source is at
https://github.com/ethereumjs/ethereumjs-monorepo and in the packages installed by `npm ci`, at the versions in `package-lock.json`.

`web/tearoff.wasm` is built from `core/` and the Rust crates pinned in `core/Cargo.lock`, among them the
Zcash crates `orchard`, `zcash_primitives`, `zcash_note_encryption`, `zcash_protocol` and `zcash_address`
(MIT or Apache-2.0).
