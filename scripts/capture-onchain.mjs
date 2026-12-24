// Saves what the two public sources answered for the example payment, for offline tests.
import { readFileSync, writeFileSync } from 'node:fs'
import { bytesToHex, firstMessage } from '../web/lightwalletd.js'
import { nodeBlock } from '../web/onchain.js'

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url)))
const config = read('../web/config.json')
const { height } = read('../fixtures/payment.json')
const id = [0x08]
for (let n = height; ; n = Math.floor(n / 128)) {
  id.push(n < 128 ? n : (n % 128) | 0x80)
  if (n < 128) break
}
const frame = new Uint8Array([0, 0, 0, 0, id.length, ...id])
const res = await fetch(`${config.lightwalletd}/cash.z.wallet.sdk.rpc.CompactTxStreamer/GetBlock`, {
  method: 'POST', headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1' }, body: frame,
})
const out = {
  note: 'Real answers from the public Zcash testnet lightwalletd and full node, saved for offline tests.',
  capturedAt: new Date().toISOString(), lightwalletd: config.lightwalletd, fullNode: config.fullNode,
  compactBlock: bytesToHex(firstMessage(new Uint8Array(await res.arrayBuffer()))),
  node: await nodeBlock(config.fullNode, height),
}
writeFileSync(new URL('../fixtures/onchain.json', import.meta.url), JSON.stringify(out, null, 1) + '\n')
console.log('fixtures/onchain.json written')
