// Deploy to the public BSC testnet. Needs a little tBNB on the throwaway deployer address.
//   node scripts/deploy.mjs            -> writes web/deployment.testnet.json
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPublicClient, http, formatEther } from 'viem'
import { ROOT, TESTNET_RPC, chainFor, deploy, deployer } from './chain.mjs'

const account = deployer()
const pub = createPublicClient({ chain: chainFor(TESTNET_RPC), transport: http(TESTNET_RPC) })
const balance = await pub.getBalance({ address: account.address })
console.log(`deployer ${account.address}  balance ${formatEther(balance)} tBNB`)
if (balance === 0n) {
  console.log('No tBNB yet. Send about 0.02 tBNB to that address, then run this again.')
  process.exit(2)
}
const { merchants } = JSON.parse(readFileSync(join(ROOT, 'web/config.json'), 'utf8'))
const d = await deploy({ rpc: TESTNET_RPC, account, merchants })
writeFileSync(join(ROOT, 'web/deployment.testnet.json'), JSON.stringify(d, null, 2) + '\n')
console.log(d)
