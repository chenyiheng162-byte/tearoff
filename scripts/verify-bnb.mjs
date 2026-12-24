// Has a public BSC testnet node run the Zcash check on the real payment. Read-only: no key, no gas.
//   node scripts/verify-bnb.mjs
// If the backstop is deployed, its own address is asked. If not, the same bytecode is lent to the node
// for this one call (an eth_call state override); nothing is deployed and the output says so.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPublicClient, decodeFunctionResult, encodeFunctionData, formatUnits, http } from 'viem'
import { ROOT, TESTNET_RPC, chainFor, lentBackstop } from './chain.mjs'
import { receiverPoints } from './pallas.mjs'
import { BACKSTOP_ABI, buildProof } from '../web/backstop.js'
import { decodeReceipt } from '../web/protocol.js'

const json = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'))
const deployment = json('web/deployment.testnet.json')
const payment = json('fixtures/payment.json')
const pub = createPublicClient({ chain: chainFor(TESTNET_RPC), transport: http(TESTNET_RPC, { timeout: 60_000 }) })
const proof = await buildProof({ receipt: decodeReceipt(payment.receipt), raw: payment.raw, node: json('fixtures/onchain.json').node })

if (deployment.backstop?.address) {
  const [, payee, amount, seen] = await pub.readContract({ address: deployment.backstop.address, abi: BACKSTOP_ABI, functionName: 'check', args: [proof, 0n] })
  console.log(`deployed backstop ${deployment.backstop.address}`)
  report(payee, amount, seen)
} else {
  const lent = await lentBackstop({ pub, deployment, receivers: json('web/config.json').merchants.map((m) => receiverPoints(m.receiver)) })
  const { data } = await pub.call({
    to: lent.address, data: encodeFunctionData({ abi: BACKSTOP_ABI, functionName: 'check', args: [proof, 0n] }), stateOverride: lent.stateOverride, gas: 45_000_000n,
  })
  const [, payee, amount, seen] = decodeFunctionResult({ abi: BACKSTOP_ABI, functionName: 'check', data })
  console.log('backstop not deployed yet: bytecode lent to the node for this call only')
  report(payee, amount, seen)
}

function report(payee, amount, seen) {
  if (seen.txid !== `0x${payment.txid}`) throw new Error('the contract read another transaction')
  console.log(`node ${TESTNET_RPC}\nZcash block ${seen.blockHash.slice(2)}\ntransaction ${seen.txid.slice(2)}`)
  console.log(`read by the contract: ${formatUnits(seen.zatoshi, 8)} TAZ, payee ${payee}, ${formatUnits(amount, 6)} tUSD`)
}
