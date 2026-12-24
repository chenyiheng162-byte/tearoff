# Submission notes: ZEC x NoirWallet (Shielded Labs x NoirWallet)

Draft prepared with AI assistance. Nothing has been submitted.

**Name** Tearoff
**One line** Pay private in shielded ZEC, get paid back on BNB Chain by showing one payment, not your wallet.
**Tracks** ZEC x NoirWallet

## Description (paste into HackQuest)

**Problem.** A contributor pays a DAO expense in shielded ZEC. To be reimbursed they send a screenshot,
which is easy to fake, or a viewing key, which exposes their whole history.

**ZEC use case.** Tearoff discloses a single shielded output with its outgoing cipher key. The treasurer
opens that one payment (amount, merchant, memo) in the browser; the memo already names the BNB pool and payee.

**Value to BNB Chain.** ZEC spending can be reimbursed from a BNB Chain treasury, once per output, with a
BNB Attestation Service record that anyone holding the receipt can check.

**Status.** Testnet only. The Zcash payment is real; the pool is deployed on public BSC testnet and has reimbursed that payment once: https://testnet.bscscan.com/tx/0x1dd303c3511e9463ace3a5837f265948b94abfd2ecef2111d044b1f4b8161128
The Noir Wallet buttons were tested against a mock, not the extension. Built with AI assistance.

## Against the judging criteria

| Criterion | What we show | Honest gap |
|---|---|---|
| Functionality | Real testnet payment -> one-output receipt -> independent opening -> reimbursement -> second claim refused; tests for each | The demo video shows the BNB side on a local fork; the same contract is now on public BSC testnet |
| Real use of ZEC | ZEC is the money that was spent; the product is selective disclosure of that spend (Ironwood output, memo, OCK) | The pool pays a stablecoin, not ZEC |
| Value to BNB Chain | ZEC-funded expenses reimbursed from BNB Chain treasuries; a BAS record that the page reads back and checks against the receipt, plus a ledger | The contract cannot verify Zcash |
| Experience | One static page; one button shows a real payment without a wallet; a button asks Noir Wallet for the key, so nothing has to be copied | Noir Wallet tested against a mock only, never the extension |
| Sustainability | No server, no custody by us; a treasury funds its own pool and can withdraw | Single treasurer; fixed rate; no price feed |

## Required deliverables

The HackQuest form marks four fields as mandatory: Codebase URL, App website URL, URL of the X post
introducing the product, Video pitch URL.

| Item | State |
|---|---|
| Code repository | local git repository, not pushed |
| Application web page | `web/` (static), not hosted yet |
| Video | `video/tearoff-demo.mp4` (1:44), silent with English captions, recorded from the real page; the Noir Wallet in it is a labelled mock |
| X introduction post | draft below, not posted |
| Verifiable ZEC flow | Zcash testnet txid `cca9ef317a01dc53e901d06d51c74cacb1757a42ccc1578412e5e93c0edddc39` (block 4778785) |
| BNB Chain transaction hashes | Reimbursement `0x1dd303c3511e9463ace3a5837f265948b94abfd2ecef2111d044b1f4b8161128`; pool deployment `0x42a56d2f135bdaa19547802e2e75c0c0053e97c50a8e1bf44fc312ef74cdfdc6`; schema registration `0x2733bae9511363e4ee095979af1e80cd5c7a78d0597921fa71b683ed2dc6c225`; pool funding `0xcf25c6af44bec763a2c2f6ae3ea9565565836247d15c6b2677c5210ffa222900` |

## X post (draft)

> Paid a bill in shielded ZEC? Get reimbursed on BNB Chain without handing over your wallet.
> Tearoff gives the treasurer the key to ONE output: amount, merchant, memo. Nothing else.
> Testnet demo, built with AI assistance. #BNBChain #Zcash

## Before submitting

1. Fund the deployer `0x4bc2B46c5782D76E186b262DD966B080Ab23F010` (about 0.02 tBNB; send nothing from it except through the script, the pool address must be its nonce 1). Run `npm run deploy`: it deploys, makes the reimbursement and writes `web/deployment.testnet.json`. Commit that file and copy `reimbursement.tx` into the table above.
2. Push the repository, host `web/`, re-record if the banner should say BSC testnet, upload the video, post on X.
3. Check the hackathon page for the payout currency and any identity requirement; neither was stated on 2026-12-23.
