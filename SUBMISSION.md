# For judges: Shielded Labs x NoirWallet track

Built with AI assistance. Testnets only.

| Criterion | Where to check it | Limit |
|---|---|---|
| Functionality | **Replay the whole flow** (a finished testnet payment, re-checked in your browser) on the [live page](https://chenyiheng162-byte.github.io/tearoff/): receipt, opening, BNB record, the payment confirmed by a second operator's full node, a second claim refused by the public pool, tampered key. **Check it yourself, without this page** (step 2) or `npm run verify` repeats the Zcash checks outside the page. `npm run demo` to press Reimburse yourself on a local fork | On the public pool only its treasurer can pay; the second claim is simulated with `eth_call` |
| ZEC adoption | A real shielded (Ironwood) testnet payment, [txid](https://testnet.zecblock.com/tx/cca9ef317a01dc53e901d06d51c74cacb1757a42ccc1578412e5e93c0edddc39), block 4778785; that one output is disclosed by its outgoing cipher key | The pool pays a stablecoin, not ZEC |
| BNB Chain value | [Reimbursement transaction](https://testnet.bscscan.com/tx/0x1dd303c3511e9463ace3a5837f265948b94abfd2ecef2111d044b1f4b8161128), pool `0xe7890Ed408b73A34518b813704dAccB866eC122f`, BAS record read back by the page | The contract cannot verify Zcash; the treasurer decides. The treasurer's browser checks the block header, Merkle root, Equihash, 10 confirmations and the output commitment, not which chain has the most work or the proofs in the block |
| User experience | One static page, one button, nothing to install. The viewing key is used in the browser and not sent | The page finds the real Noir Wallet extension (2.3.0); address and key export are tested against a mock only; paying through it is untested |
| Adoption potential | [Who it is for](README.md#who-it-is-for-and-what-bnb-chain-gets) | The production work listed there is not done |
