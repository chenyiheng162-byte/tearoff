// Turns one real testnet payment into the public example and the test fixture.
//   node scripts/fixture.mjs <txid>
// Reads the payer's test viewing key from outside the repository. That wallet is a throwaway testnet
// one, so its viewing key (not a spending key) is published with the example for judges to try step 1.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from './chain.mjs'
import { HOME } from './testnet/session.mjs'
import { loadCore } from '../web/core.js'
import { getTransaction } from '../web/lightwalletd.js'
import { encodeReceipt } from '../web/protocol.js'

const txid = process.argv[2]
const configFile = join(ROOT, 'web/config.json')
const config = JSON.parse(readFileSync(configFile, 'utf8'))
const core = await loadCore(readFileSync(join(ROOT, 'web/tearoff.wasm')))
config.merchants[0].receiver = core({ op: 'receiver', address: config.merchants[0].address }).receiver

const { raw, height } = await getTransaction(config.lightwalletd, txid)
if (!height) throw new Error('not mined yet')
const ufvk = readFileSync(join(HOME, 'payer.ufvk'), 'utf8').trim()
const { outputs } = core({ op: 'disclose', tx: raw, ufvk })
const paid = outputs.find((o) => o.receiver === config.merchants[0].receiver)
if (!paid) throw new Error('no output to the merchant in this transaction')
const receipt = encodeReceipt({ txid, ...paid })

writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n')
writeFileSync(join(ROOT, 'web/example.json'), JSON.stringify({ receipt, txid, ufvk }, null, 2) + '\n')
writeFileSync(join(ROOT, 'fixtures/payment.json'), JSON.stringify({
  txid, height, raw, receipt, zatoshi: paid.zatoshi, memo: paid.memo, receiver: paid.receiver,
  outputsSentByPayer: outputs.length, changeOutputs: outputs.filter((o) => o.change).length,
}, null, 2) + '\n')
console.log(receipt, paid)
