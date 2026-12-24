// Writes web/lent.json: what the hosted page sends to a BSC testnet node to have it run the backstop's Zcash
// check while the backstop is not deployed there. Rebuild it whenever a contract or the merchant list changes.
//   npm run build:lent
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPublicClient, http } from 'viem'
import { ROOT, TESTNET_RPC, chainFor, lentBackstop } from './chain.mjs'
import { receiverPoints } from './pallas.mjs'

const json = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'))
const pub = createPublicClient({ chain: chainFor(TESTNET_RPC), transport: http(TESTNET_RPC, { timeout: 60_000 }) })
const lent = await lentBackstop({ pub, deployment: json('web/deployment.testnet.json'), receivers: json('web/config.json').merchants.map((m) => receiverPoints(m.receiver)) })
writeFileSync(join(ROOT, 'web/lent.json'), JSON.stringify(lent) + '\n')
console.log('web/lent.json written')
