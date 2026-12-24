// Adds the backstop to the public BSC testnet deployment. Needs about 0.003 tBNB at 0.1 gwei on the
// throwaway deployer address. Every step is saved, so it is safe to run again after a failure.
//   node scripts/deploy-backstop.mjs     -> adds "backstop" to web/deployment.testnet.json
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPublicClient, formatEther, formatUnits, http } from 'viem'
import { ROOT, TESTNET_RPC, chainFor, deployBackstop, deployer } from './chain.mjs'
import { receiverPoints } from './pallas.mjs'
import { BACKSTOP_ABI, buildProof } from '../web/backstop.js'
import { decodeReceipt } from '../web/protocol.js'

const json = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'))
const file = 'web/deployment.testnet.json'
const deployment = json(file)
const account = deployer()
if (account.address.toLowerCase() !== deployment.treasurer.toLowerCase()) throw new Error('the key file is not the pool treasurer')
const pub = createPublicClient({ chain: chainFor(TESTNET_RPC), transport: http(TESTNET_RPC) })
console.log(`deployer ${account.address}  balance ${formatEther(await pub.getBalance({ address: account.address }))} tBNB`)

const save = (backstop) => writeFileSync(join(ROOT, file), JSON.stringify({ ...deployment, backstop }, null, 2) + '\n')
const backstop = await deployBackstop({
  rpc: TESTNET_RPC, account, deployment, done: deployment.backstop, save,
  receivers: json('web/config.json').merchants.map((m) => receiverPoints(m.receiver)),
  objectionPeriod: 600, // ten minutes, so that the whole path can be shown on testnet; days in real use
})

// Ask the public contract to check the real payment, from the saved block.
const payment = json('fixtures/payment.json')
const proof = await buildProof({ receipt: decodeReceipt(payment.receipt), raw: payment.raw, node: json('fixtures/onchain.json').node })
const [claimKey, payee, amount, seen] = await pub.readContract({ address: backstop.address, abi: BACKSTOP_ABI, functionName: 'check', args: [proof, 0n] })
if (seen.txid !== `0x${payment.txid}` || claimKey !== deployment.reimbursement.claimKey) throw new Error('the public contract read something else')
console.log(`backstop ${backstop.address}\nverifier ${backstop.verifier}\nit read the Zcash payment itself: ${formatUnits(seen.zatoshi, 8)} TAZ, payee ${payee}, ${formatUnits(amount, 6)} tUSD`)
