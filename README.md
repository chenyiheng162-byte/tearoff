# Tearoff

**Pay privately. Get paid back. Show the treasurer one payment, not your wallet.**

You bought hosting, a domain or a day of design work for a DAO and paid in shielded ZEC.
To be reimbursed you currently send a screenshot (easy to fake) or your viewing key (exposes
everything). Tearoff hands the treasurer the *outgoing cipher key of one output* instead. It
opens that payment and nothing else; the treasurer then reimburses once from a pool on BNB Chain.
If the treasurer never answers, a second contract that the treasurer has set up and funded in advance can check the
shielded payment itself and pay, unless the treasurer objects in time. It is not yet on the public testnet; try it on the
practice copy (see [what is deployed](#no-answer-from-the-treasurer)).

Built for the BNB Chain Privacy Hackathon, Shielded Labs x NoirWallet track. Built with AI assistance.

- **Live demo:** https://chenyiheng162-byte.github.io/tearoff/ (press **Replay the whole flow**, no wallet needed: it re-checks a finished testnet payment and pays nothing new;
  or **Be the treasurer yourself**: reimburse that payment, or claim it without the treasurer, on a private copy of BSC testnet in the tab)
- **Video** (85 s, silent, English captions, recorded from the hosted page on public testnets): https://github.com/chenyiheng162-byte/tearoff/releases/download/v0.1.0/tearoff-demo.mp4
- **On chain:** [Zcash testnet payment](https://testnet.zecblock.com/tx/cca9ef317a01dc53e901d06d51c74cacb1757a42ccc1578412e5e93c0edddc39) ·
  [reimbursement on BSC testnet](https://testnet.bscscan.com/tx/0x1dd303c3511e9463ace3a5837f265948b94abfd2ecef2111d044b1f4b8161128) ·
  [pool contract](https://testnet.bscscan.com/address/0xe7890Ed408b73A34518b813704dAccB866eC122f)

## Who it is for, and what BNB Chain gets

DAOs, grant programs and small teams that hold their budget in stablecoins on BNB Chain and have
contributors who pay bills in shielded ZEC. A screenshot is easy to fake and a viewing key exposes the whole
account. Disclosing a single Zcash payment instead is not new ([prior work](#prior-work)); Tearoff adds the
reimbursement: the payment names a BNB Chain payee, the pool refuses a second claim for it, and each payout
leaves a BNB Attestation Service record.

- **For the contributor:** ZEC stays usable for real expenses without exposing balance or history.
- **For the treasury:** the treasurer's browser checks the payment, and the pool refuses a second claim with
  the same claim key. The pool contract does not verify Zcash, so a treasurer who enters a made-up key could
  still pay twice ([limits](#limits)). Payouts made through the pool leave a
  ledger other people can read on BNB Chain.
- **When the treasurer goes quiet:** silence no longer blocks the payment, if the treasury has set up and funded the
  backstop contract. The treasurer can still refuse, with a public reason, before the time to object ends; see
  [No answer from the treasurer](#no-answer-from-the-treasurer).
- **For BNB Chain:** the payout happens there: stablecoin transfers from a BNB pool and a BNB
  Attestation Service record per claim.
- **To keep it going:** there is no server and no custody by us; each treasury deploys and funds its own
  pool. Before real use it needs a multisig treasurer, a price source instead of the fixed rate, a real
  stablecoin, a managed merchant list, Zcash mainnet with a lightwalletd the treasury trusts, an audit,
  and a full test with the Noir Wallet extension. None of these is done.

## Press every button without a wallet

On the public testnet only the pool's treasurer can pay, and the example payment is already reimbursed. **Be the treasurer
yourself (practice copy)** on the live page starts a small EVM in the browser tab ([ethereumjs](https://github.com/ethereumjs/ethereumjs-monorepo)),
sends it the creation transactions of our contracts from the published treasurer address, and points the page at it. The pool
therefore gets the address that the real Zcash payment names in its memo, and the example is still unpaid there. You can:

- reimburse it, read back the BNB Attestation Service record and see a second claim refused (`AlreadyClaimed`);
- or leave the treasurer silent: hand the contract the real Zcash block, open a claim, skip the 7 days, trigger the payout; or object as the treasurer;
- or do both, and see a late reimbursement close the waiting claim without a second payout. **Start over with a fresh copy** makes the payment unpaid again.

The Zcash data is the real public testnet's. The public full node allows about 5 calls a minute; when it refuses, the practice copy uses the page's own
copy of the example block (`web/saved-block.json`), re-hashes it, compares it with lightwalletd and says so. The BNB Attestation Service code and state are read from a public BSC testnet node
when needed. Everything written stays in the tab: no transaction reaches a public chain, no signature is checked (the page acts
as whichever account the button needs), and reloading forgets it. It shows that the contracts behave as described, not that they are deployed.

`web/practice.json` holds those creation transactions, made from `contracts/` by `npm run build:practice`; a test compiles the
contracts again and compares.

## Run it in one minute

Needs Node 22+. The browser module (`web/tearoff.wasm`) and bundle are committed, so no Rust is needed.

```bash
npm ci
npm run demo        # forks BSC testnet locally, deploys the pool, serves http://localhost:4173
```

Open the page and press **Check a real Zcash testnet payment**, then **Reimburse** (or **Replay the whole
flow** to see every step at once). Open the same
page in another browser and check the payment again: it shows **Already reimbursed**, with the BAS
record checked against the receipt. **Change one character of the key**: nothing opens.
**Check several receipts at once** takes one receipt per line, checks each on its own, counts a repeated
payment once, sums the valid ones and exports a CSV (cells starting like a spreadsheet formula are
escaped and the `counted_` columns add up to the page's total). A pool payout carries its BAS record.
A backstop payout counts as reimbursed too, with the reason in the CSV and no BAS record.
A button there fills in three example lines: one good, one repeat, one broken. Reimbursing stays one receipt at a time.
**Try to claim it again (dry run)** asks the pool contract, without a transaction, and it refuses.

Use `localhost`, not `127.0.0.1`: Noir Wallet is only injected on https pages and `localhost`.

To try the contributor's side, press **Fill in the throwaway example key**, then **Tear off the
receipt**. That is the viewing key of the disposable testnet wallet that made the payment (a viewing
key, not a spending key), published for this purpose.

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
   The viewing key comes from **Tear off with Noir Wallet** (`zcash.exportViewingKey()`) or is pasted.
   It can see the whole account; the page uses it for this derivation and does not store or send it.
3. The treasurer's browser downloads the transaction from a public lightwalletd (gRPC-web),
   recomputes the txid, opens the output (`try_output_recovery_with_ock`) and checks: mined,
   listed merchant, memo names this pool, within the cap. It then takes a second look at the chain
   (below), and the **Reimburse** button stays off unless both agree.
4. `TearoffPool.reimburse` pays a demo stablecoin to the payee named in the memo and writes a record
   to the **BNB Attestation Service**: claim key, payee, tUSD amount and a commitment to the ZEC
   amount and merchant, salted with the OCK.
5. The claim key is `SHA-256(ock, txid, pool, output)`, so every treasurer client derives the same one
   and the pool refuses a second claim. Anyone holding the receipt can read the record back and
   check it; the page also lists the pool's ledger from BAS.

The paying account must spend from its **Orchard/Ironwood** balance. A payment funded from Sapling
would use a different outgoing viewing key and Tearoff would not find it (inferred from the protocol,
not tested).

The page talks to Noir Wallet through the official `@noir-wallet/sdk`, not the
`zcash-wallet-adapter` package linked from the track page: the receipt needs the payer's viewing key,
the SDK offers `exportViewingKey()`, and the adapter's Noir source had no such method when checked on
24 December 2026.

## No answer from the treasurer

`contracts/ShieldedPaymentVerifier.sol` opens **one shielded Zcash output inside the EVM**. It is given a block
header, the transaction and the receipt's one-output key, and trusts none of them. In one call it checks:

| Step | How |
|---|---|
| The block carries work | double SHA-256 of the header against its target, and the Equihash (200, 9) solution, through the BLAKE2 precompile |
| The transaction is in it | version 6 transaction id rebuilt from its digests (ZIP 244, ZIP 229), then the Merkle path to the header |
| What the output paid | ChaCha20-Poly1305 and Pallas arithmetic in Solidity: the one-output key gives the receiver and the ephemeral secret, which decrypt amount and memo |
| That Zcash accepted those values | the Sinsemilla note commitment is recomputed and must equal the one in the transaction. A payer can write anything into the encrypted note; it cannot fake this |

`contracts/TearoffBackstop.sol` uses it. Anyone can open a claim for a payment to a listed merchant whose memo names the
pool. The treasurer has a fixed time to object, with a public reason. If they stay silent, anyone can trigger the
payout, and only the payee in the memo is paid. The claim key is the one the pool uses, so a payment the pool already
reimbursed is refused. Money promised to an open claim cannot be withdrawn. No admin key can change the contract.

Opening a claim costs about 2.4 million gas (measured on a local chain).

**The price is privacy for that one payment.** The key is in the call data, so anyone can read its amount, merchant and memo.
The normal path publishes none of the merchant, memo or transaction id. Balance and other payments stay hidden either way.

What it does not do:

- It does not follow the Zcash chain, so it cannot tell whether a block is on the chain with the most work, and like any
  light client it leaves the zero-knowledge proofs to the miners. Faking a claim means mining a block at the accepted
  difficulty. On mainnet the target must be set near the current one and the fund kept below what a block earns; the time
  to object is the second line of defence. Testnet blocks are cheap, so testnet shows that the check works, not that it is safe.
- It needs the treasurer to have set up and funded the backstop, and to list merchants in it. Money not yet promised to a
  claim can still be withdrawn, and an objection is final: the contract does not judge whether it was fair.
- Only version 6 transactions paid entirely from the Ironwood pool.
- The pool does not know the backstop. The page looks there before the treasurer pays; a treasurer who bypasses the page
  could pay a claim that the backstop has already settled.
- Not audited.

```bash
npm run verify:bnb        # a public BSC testnet node runs the check on the real payment: no key, no gas
npm run deploy:backstop   # adds it to the public testnet pool; safe to run again
```

It is on public BSC testnet once `web/deployment.testnet.json` has a `backstop` entry. Until then step 3 of the hosted page
hands a public BSC testnet node the contract's bytecode (`web/lent.json`, from `npm run build:lent`) for one read-only call: the
node runs the whole check on the real payment, nothing is stored, and no claim can be opened. The page says so. Opening,
objecting and the payout can then only be tried on the practice copy in the page or on a local fork, with `npm run demo`.

## Checking the payment on chain, without taking one server's word

| Row on the page | What is compared |
|---|---|
| Second source | A full node run by another operator (Tatum's public Zcash testnet gateway, JSON-RPC) has the txid in the same block, with the same block hash as the lightwalletd's compact block. |
| Header re-hashed | The browser double-SHA-256s the raw header to get that block hash, rebuilds the txid Merkle root from the block's txid list and compares it with the header's. |
| Proof of work | The browser verifies the block's Equihash (200, 9) solution (`web/equihash.js`) and that the hash is within the header's target, which must not be easier than testnet allows. |
| Depth | Confirmations reported by the full node. At least 10 (`minConfirmations` in `web/config.json`), the number [ZIP 315](https://zips.z.cash/zip-0315) recommends before relying on funds from someone else; about 13 minutes. |
| Disclosed output | The note commitment (`cmx`) listed for that output position in the lightwalletd's compact block is in the transaction bytes (whose txid the full node lists in the block), and the key stops opening the output if one bit of it is changed. |

**Check it yourself, without this page** under the checks shows the block hash, Merkle root, `cmx`,
ephemeral key and two `curl` commands that print the same values from the full node. From a checkout, `npm run verify -- <receipt>` (default: the example) runs the
same five checks in Node and then asks the BNB testnet pool whether the receipt was already paid.
For a paid receipt the page also shows that the BNB record is later than the Zcash block.

Not checked: that this block is on the chain with the most work, or the zero-knowledge proofs inside it.
Testnet allows very easy blocks, so its proof of work costs far less to fake than mainnet's; before real
use a treasurer should run their own node. The public full node allows about 5 calls a minute without an account and
each block takes 2, so a batch spanning many blocks can show "Not checked"; try again after a minute.

## What has actually been run

| Piece | Status |
|---|---|
| Real shielded (Ironwood) payment on Zcash testnet with the Tearoff memo | done, see `fixtures/payment.json` |
| Opening that output from its OCK, and re-deriving the OCK from the payer's viewing key | tested (`test/core.test.mjs`) |
| The five chain checks, on the real block 4778785 | run live against both public sources (page in headless Chrome, and `npm run verify`); tampered answers are tested offline against saved real answers (`test/onchain.test.mjs`). The page tests replay the saved full-node answers because of its rate limit |
| The on-chain check and the backstop | tested on a plain local chain with the real testnet payment and block (`test/backstop.test.mjs`): amounts and payee read correctly, changed bytes in each part refused, a false amount fails the commitment, the time to object, objection, one payout, no double payment with the pool. The page's step 3 is tested on a local fork, and as hosted: a public BSC testnet node runs the check on the real payment (`test/ui.test.mjs`) |
| Pool rules, one claim per output, BAS record, resumable deploy | tested on a **local fork** of BSC testnet with the real BAS contract (`test/pool.test.mjs`) |
| The page: one-button flow on the fork and on the public deployment, second claim refused by the public pool (simulated with `eth_call`, nothing sent), two browsers, empty input | tested in headless Chrome (`test/ui.test.mjs`) |
| The practice copy | the contracts in the JavaScript EVM, with the real BNB Attestation Service and the real Zcash payment: one payout, a second claim, a stranger and an early payout refused, claim without the treasurer, objection (`test/practice.test.mjs`); the hosted page in headless Chrome at 390 and 1280 px, no local chain: reimbursed, claimed, objected to, reimbursed while a claim waits, and with the public full node refusing (`test/practice-page.mjs`; the full node's answers are saved ones there) |
| Batch check of receipts and CSV export (at most 50 lines) | tested: splitting, duplicates, totals and CSV escaping (`test/core.test.mjs`); three receipts, one repeated and one broken, on a local fork in headless Chrome (`test/ui.test.mjs`) |
| Noir Wallet buttons (`@noir-wallet/sdk`: pay, viewing key export, BNB address) | **mock provider only** (`test/ui.test.mjs`); no payment has been made with the real extension |
| Real Noir Wallet extension (2.3.0 testnet build from source, commit `1904b9c`): the page finds its Zcash and BNB Chain providers | tested in headless Chrome (`test/noir-extension.mjs`) |
| Real extension: address and viewing key approvals, payment, and whether its exported key opens a Noir-sent payment | **not tested**; the script has the two approvals but no payment step, and that part has not been run |
| Deployment to public BSC testnet | **done** on 24 December 2026: pool [`0xe7890Ed408b73A34518b813704dAccB866eC122f`](https://testnet.bscscan.com/address/0xe7890Ed408b73A34518b813704dAccB866eC122f), reimbursement of the example payment [`0x1dd303c3…`](https://testnet.bscscan.com/tx/0x1dd303c3511e9463ace3a5837f265948b94abfd2ecef2111d044b1f4b8161128). The same payment cannot be claimed again |

```bash
npm test            # core, chain checks and pool
npm run verify      # live check of a receipt against public nodes
npm run test:interaction  # page interactions with fixture servers, needs Google Chrome only
npm run test:stale  # page: the Reimburse button never outlives its receipt; needs Google Chrome, no network
npm run test:ui     # page; needs Google Chrome
npm run test:practice   # the page's practice copy; needs Google Chrome and network
```

With the real extension (build it from [its source](https://github.com/NoirWallet/noir-wallet)):

```bash
pnpm install && pnpm build:extension:testnet     # in the noir-wallet checkout
NOIR_EXTENSION=<checkout>/packages/extension/e2e-dist/testnet-build-check npm run test:noir
```

## Limits

- On the normal path the pool contract does **not** verify Zcash, and does not check the merchant list. The
  treasurer, who is spending the money, is the verifier. Only the backstop checks Zcash on chain, within the limits above.
- "Claimed once" holds for clients that derive the claim key as above. A treasurer who passes a
  made-up key can pay again, as they could with any transfer; the commitment then gives them away
  to anyone holding the receipt.
- Public on BNB Chain: payee, tUSD amount (so, at the fixed rate, the ZEC amount) and time.
  Merchant, memo and Zcash txid are not published.
- Two public servers agreeing is not consensus verification: see "Checking the payment on chain".
- The lightwalletd server sees which transaction ids and blocks a browser asks for, the full node sees
  the block heights (and the txid only if you run the hand-check command), and the BNB RPC server sees
  which claim keys it looks up (the page asks publicnode first; only if that node fails it asks
  data-seed-prebsc-1-s1.bnbchain.org, then drpc.org).
- An OCK that opens an output shows the holder has the sender's view of it, not who they are.
- A payer and merchant who collude (kickback) are not detected. The demo rate and tUSD are fake.

## Prior work

Disclosing one output with an outgoing cipher key is part of the Zcash protocol and others have
built on it, for example [Glasspane](https://github.com/dolepee/glasspane),
[quittance](https://github.com/RaYYeR220/quittance) and [zceipt](https://github.com/danielAsaboro/zceipt).
No code from them is used. Tearoff's part is the reimbursement: binding the payment to a BNB Chain
payee, pool rules, one-time claims and an attestation that can be checked against the receipt.

## Rebuilding

```bash
npm run build:core   # Rust + the wasm32-unknown-unknown target
npm run build        # web/bundle.js and web/practice.bundle.js
npm run build:practice   # web/practice.json, after any change to contracts/ or the merchant list
node scripts/sinsemilla-table.mjs   # contracts/sinsemilla-s.bin, whose hash the verifier checks
```

The testnet payment was made with `scripts/testnet/wallet.mjs`: sync and proving use
[`@onekeyfe/zcash-runtime`](https://www.npmjs.com/package/@onekeyfe/zcash-runtime) (librustzcash in
WebAssembly, third party) in headless Chrome; signing uses the official `pczt` crate (`core/src/sign.rs`).
The wallet is throwaway and lives outside the repository.

## Deploy the page

`web/` is static: copy it to any static host. Without a deployment file it opens and checks receipts
but cannot pay. `npm run deploy` deploys to BSC testnet, makes the one real reimbursement for the
example payment and writes both into `web/deployment.testnet.json`; the hosted page then shows that
payment as reimbursed, with the BscScan transaction and the matching BAS record. Only the pool's
treasurer can pay further receipts. It is safe to run again if it stops half way.

MIT licence. Third-party code in the committed builds is listed in [NOTICE.md](NOTICE.md).
