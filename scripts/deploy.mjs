// Deploy to the public BSC testnet, then make the one real reimbursement for the example payment.
// Needs a little tBNB on the throwaway deployer address. Safe to run again after a failure.
//   node scripts/deploy.mjs            -> writes web/deployment.testnet.json
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPublicClient, http, formatEther } from 'viem'
import { ROOT, TESTNET_RPC, chainFor, deploy, deployer } from './chain.mjs'
import { reimburseExample } from './reimburse.mjs'

const account = deployer()
const pub = createPublicClient({ chain: chainFor(TESTNET_RPC), transport: http(TESTNET_RPC) })
const balance = await pub.getBalance({ address: account.address })
console.log(`deployer ${account.address}  balance ${formatEther(balance)} tBNB`)
if (balance === 0n) {
  console.log('No tBNB yet. Send about 0.02 tBNB to that address, then run this again.')
  process.exit(2)
}
const file = join(ROOT, 'web/deployment.testnet.json')
const save = (d) => writeFileSync(file, JSON.stringify(d, null, 2) + '\n')
const d = await deploy({ rpc: TESTNET_RPC, account })
save(d)
d.reimbursement = await reimburseExample({ rpc: TESTNET_RPC, account, deployment: d })
save(d)
console.log(d)
