# Submission notes: ZEC x NoirWallet (Shielded Labs x NoirWallet)

Draft prepared with AI assistance. Nothing has been submitted.

**Name** Tearoff
**One line** Pay private in shielded ZEC, get paid back on BNB Chain by showing one payment, not your wallet.
**Tracks** ZEC x NoirWallet

## Against the judging criteria

| Criterion | What we show | Honest gap |
|---|---|---|
| Functionality | Real testnet payment -> one-output receipt -> independent opening -> reimbursement -> second claim refused; tests for each | BNB side runs on a local fork until the pool is deployed |
| Real use of ZEC | ZEC is the money that was spent; the product is selective disclosure of that spend (Ironwood output, memo, OCK) | The pool pays a stablecoin, not ZEC |
| Value to BNB Chain | Brings ZEC-funded expenses to BNB Chain treasuries; uses the BNB Attestation Service as the audit trail | The contract cannot verify Zcash |
| Experience | One static page, two roles, three steps; says what is and is not handed over | Contributor must export a viewing key; Noir path untested |
| Sustainability | No server, no custody by us, no token; a treasury funds its own pool and can withdraw | Single treasurer; fixed rate; no price feed |

## Required deliverables

| Item | State |
|---|---|
| Code repository | local git repository, not pushed |
| Application web page | `web/` (static), not hosted yet |
| Video | `video/tearoff-demo.mp4` (1:31), silent with English captions, recorded from the real page |
| X introduction post | draft below, not posted |
| Verifiable ZEC flow | Zcash testnet txid `cca9ef317a01dc53e901d06d51c74cacb1757a42ccc1578412e5e93c0edddc39` (block 4778785) |
| BNB Chain transaction hashes | **none on a public chain** until deployed |

## X post (draft)

> Paid a bill in shielded ZEC? Get reimbursed on BNB Chain without handing over your wallet.
> Tearoff gives the treasurer the key to ONE output: amount, merchant, memo. Nothing else.
> Testnet demo, built with AI assistance. #BNBChain #Zcash

## Before submitting

1. Fund the deployer `0x4bc2B46c5782D76E186b262DD966B080Ab23F010` (about 0.02 tBNB; send nothing from it before deploying, the pool address must stay at nonce 1) with test BNB, deploy, commit `web/deployment.testnet.json`, make one reimbursement and record its BscScan hash here.
2. Push the repository, host `web/`, re-record if the banner should say BSC testnet, upload the video, post on X.
3. Check the hackathon page for the payout currency and any identity requirement; neither was stated on 2026-12-23.
