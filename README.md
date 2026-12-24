# Tearoff

**Pay private. Get paid back. Show one payment, not your wallet.**

You bought hosting, a domain or a day of design work for a DAO and paid in shielded ZEC.
To be reimbursed you currently send a screenshot (easy to fake) or your viewing key (exposes
everything). Tearoff hands the treasurer the *outgoing cipher key of one output* instead. It
opens that payment and nothing else; the treasurer then reimburses once from a pool on BNB Chain.

Built for the BNB Chain Privacy Hackathon, ZEC x NoirWallet track. Built with AI assistance.

## Run it in one minute

Needs Node 22+. The browser module (`web/tearoff.wasm`) and bundle are committed, so no Rust is needed.

```bash
npm ci
npm run demo        # forks BSC testnet locally, deploys the pool, serves http://127.0.0.1:4173
```

Open the page, press **Load a real testnet example**, then **Reimburse**. Press it again: refused.
Press **Change one character of the key**: nothing opens.

The demo acts as the published treasurer address on the fork (no key needed), so the pool gets the
exact address that the real Zcash memo names.

The real payment: Zcash testnet txid
[`cca9ef31…dc39`](https://testnet.zecblock.com/tx/cca9ef317a01dc53e901d06d51c74cacb1757a42ccc1578412e5e93c0edddc39),
block 4778785.

## How it works

1. The contributor sends shielded testnet ZEC to a listed merchant with the memo
   `tearoff1:97:<pool>:<payee>`.
2. In the browser, their viewing key derives the outgoing cipher key (OCK) of that one output
   (`orchard` crate, `derive_ock`). The receipt is `tearoff1.<txid>.<pool>.<output>.<ock>`.
   The viewing key is not sent anywhere.
3. The treasurer's browser downloads the transaction from a public lightwalletd (gRPC-web),
   recomputes the txid, opens the output (`try_output_recovery_with_ock`) and checks: mined,
   listed merchant, memo names this pool, within the cap.
4. `TearoffPool.reimburse` pays a demo stablecoin to the payee named in the memo, writes a record to
   the **BNB Attestation Service** and refuses a second claim for the same output. The claim key is an
   HMAC under a treasurer secret, so BNB Chain observers cannot look up the Zcash transaction.

## What has actually been run

| Piece | Status |
|---|---|
| Real shielded (Ironwood) payment on Zcash testnet with the Tearoff memo | done, see `fixtures/payment.json` |
| Opening that output from its OCK with the WebAssembly core | tested (`test/core.test.mjs`) |
| Pool rules and BAS attestation | tested on a **local fork** of BSC testnet with the real BAS contract (`test/pool.test.mjs`) |
| Deployment to public BSC testnet | **not done** (no tBNB); `npm run deploy` does it once the printed address is funded |
| Noir Wallet "Pay" button (`@noir-wallet/sdk`) | **not tested** against the extension |
| Viewing key exported from Noir Wallet opening a Noir-sent payment | **not tested** |

```bash
npm test
```

## Limits

- The BNB contract does **not** verify Zcash. The treasurer, who is spending the money, is the verifier.
- Public on BNB Chain: payee, amount (so the ZEC amount at the fixed rate) and a merchant hash.
- "Mined" is what the lightwalletd server reports; a treasurer who distrusts it should run their own.
- An OCK that opens an output shows the holder has the sender's view of it, not who they are.
- A payer and merchant who collude (kickback) are not detected. The demo rate and tUSD are fake.

## Prior work

Disclosing one output with an outgoing cipher key is part of the Zcash protocol and others have
built on it, for example [Glasspane](https://github.com/dolepee/glasspane),
[quittance](https://github.com/RaYYeR220/quittance) and [zceipt](https://github.com/danielAsaboro/zceipt).
No code from them is used. Tearoff's part is the reimbursement: binding the payment to a BNB Chain
payee, pool rules, one-time claims and an attestation.

## Rebuilding

```bash
npm run build:core   # Rust + the wasm32-unknown-unknown target
npm run build        # web/bundle.js
```

The testnet payment was made with `scripts/testnet/wallet.mjs`: sync and proving use
[`@onekeyfe/zcash-runtime`](https://www.npmjs.com/package/@onekeyfe/zcash-runtime) (librustzcash in
WebAssembly, third party) in headless Chrome; signing uses the official `pczt` crate (`core/src/sign.rs`).
The wallet is throwaway and lives outside the repository.

## Deploy the page

`web/` is static: copy it to any static host. Without a deployment file it opens receipts but cannot
pay; after `npm run deploy` it pays on BSC testnet with the treasurer's browser wallet.

MIT licence.
