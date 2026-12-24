// Checks one Tearoff receipt from the command line, against public nodes only. No wallet, no keys.
//   node scripts/verify-onchain.mjs [receipt]     (default: the published example)
// Uses the public full node twice, so at most two runs a minute.
import { readFileSync } from 'node:fs'
import { createPublicClient, http, parseAbi } from 'viem'
import { loadCore } from '../web/core.js'
import { getCompactBlock, getTransaction } from '../web/lightwalletd.js'
import { crossCheck, nodeBlock } from '../web/onchain.js'
import { claimKey, decodeReceipt } from '../web/protocol.js'

const read = (p) => readFileSync(new URL(p, import.meta.url))
const config = JSON.parse(read('../web/config.json'))
const deployment = JSON.parse(read('../web/deployment.testnet.json'))
const core = await loadCore(read('../web/tearoff.wasm'))
const receipt = decodeReceipt(process.argv[2] ?? JSON.parse(read('../web/example.json')).receipt)
const open = (raw) => core({ op: 'open', tx: raw, pool: receipt.pool, index: receipt.index, ock: receipt.ock })

const tx = await getTransaction(config.lightwalletd, receipt.txid)
if (!(tx.height > 0)) throw new Error('the transaction is not mined')
if (open(tx.raw).txid !== receipt.txid) throw new Error('the bytes do not hash to the txid')
const compact = await getCompactBlock(config.lightwalletd, tx.height)
let node = null, nodeError
try { node = await nodeBlock(config.fullNode, tx.height) } catch (e) { nodeError = e.message }
const result = await crossCheck({
  ...receipt, raw: tx.raw, height: tx.height, compact, node, nodeError, minConfirmations: config.minConfirmations,
  opens: (raw) => { try { open(raw); return true } catch { return false } },
})
for (const r of result.rows) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.label}: ${r.detail}`)
console.log(result.facts)

const client = createPublicClient({ transport: http(config.rpc) })
const uid = await client.readContract({
  address: deployment.pool, abi: parseAbi(['function claimed(bytes32) view returns (bytes32)']),
  functionName: 'claimed', args: [await claimKey(receipt)],
})
console.log(BigInt(uid) > 0n ? `BNB testnet pool: already reimbursed, BAS record ${uid}` : 'BNB testnet pool: not reimbursed')
process.exitCode = result.ok ? 0 : 1
