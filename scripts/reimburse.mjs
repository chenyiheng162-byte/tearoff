// The treasurer's steps from a script: fetch the real payment, open the one output, run the
// same checks as the page, pay once.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPublicClient, createWalletClient, http } from 'viem'
import { ROOT, chainFor, compile } from './chain.mjs'
import { loadCore } from '../web/core.js'
import { getTransaction, latestHeight } from '../web/lightwalletd.js'
import { checks, claimKey, commitment, decodeReceipt, quote } from '../web/protocol.js'

const json = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'))

export async function reimburseExample({ rpc, account, deployment }) {
  const config = json('web/config.json')
  const receipt = decodeReceipt(json('web/example.json').receipt)
  const core = await loadCore(readFileSync(join(ROOT, 'web/tearoff.wasm')))
  const [tx, tip] = await Promise.all([getTransaction(config.lightwalletd, receipt.txid), latestHeight(config.lightwalletd)])
  const opened = core({ op: 'open', tx: tx.raw, pool: receipt.pool, index: receipt.index, ock: receipt.ock })
  const result = checks({ receipt, opened, height: tx.height, tip, deployment, merchants: config.merchants, minConfirmations: config.minConfirmations })
  if (!result.ok) throw new Error(`checks failed: ${result.rows.filter((r) => !r.ok).map((r) => r.label).join(', ')}`)

  const chain = chainFor(rpc)
  const pub = createPublicClient({ chain, transport: http(rpc) })
  const wallet = createWalletClient({ chain, transport: http(rpc), account })
  const { pool } = compile()
  const key = await claimKey(receipt)
  const at = { address: deployment.pool, abi: pool.abi }
  const before = await pub.readContract({ ...at, functionName: 'claimed', args: [key] })
  if (BigInt(before) > 0n) return { ...deployment.reimbursement, claimKey: key, attestation: before }
  const args = [key, result.memo.payee, quote(opened.zatoshi, deployment.tokensPerZec), await commitment(receipt, opened)]
  await pub.simulateContract({ ...at, functionName: 'reimburse', args, account })
  const hash = await wallet.writeContract({ ...at, functionName: 'reimburse', args })
  const r = await pub.waitForTransactionReceipt({ hash })
  if (r.status !== 'success') throw new Error('reimbursement reverted')
  return { claimKey: key, tx: hash, attestation: await pub.readContract({ ...at, functionName: 'claimed', args: [key] }) }
}
