// The chain cross-check against saved real answers (fixtures/onchain.json); no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadCore } from '../web/core.js'
import { getTransaction, hexToBytes, parseCompactBlock } from '../web/lightwalletd.js'
import { validSolution } from '../web/equihash.js'
import { crossCheck, headerFields, headerHash, meetsTarget, merkleRoot, rpc } from '../web/onchain.js'
import { decodeReceipt } from '../web/protocol.js'

const read = (p) => readFileSync(new URL(p, import.meta.url))
const fx = JSON.parse(read('../fixtures/payment.json'))
const saved = JSON.parse(read('../fixtures/onchain.json'))
const core = await loadCore(read('../web/tearoff.wasm'))
const r = decodeReceipt(fx.receipt)
const compact = parseCompactBlock(hexToBytes(saved.compactBlock))
const node = saved.node
const opens = (raw) => {
  try { core({ op: 'open', tx: raw, pool: r.pool, index: r.index, ock: r.ock }); return true } catch { return false }
}
const check = (o = {}) => crossCheck({ ...r, raw: fx.raw, height: fx.height, compact, node, opens, ...o })
const failed = async (o) => (await check(o)).rows.filter((x) => !x.ok).map((x) => x.id)
const flip = (s, at) => s.slice(0, at) + (s[at] === '0' ? '1' : '0') + s.slice(at + 1)

test('header hash and txid Merkle root are recomputed from the real block', async () => {
  assert.equal(await headerHash(node.header), node.hash)
  assert.equal(compact.hash, node.hash)
  const fields = headerFields(node.header)
  assert.equal(await merkleRoot(node.txids), fields.merkleRoot)
  assert.ok(meetsTarget(node.hash, fields.bits))
  assert.ok(!meetsTarget('f'.repeat(64), fields.bits))
  assert.ok(!meetsTarget(node.hash, 0x207fffff), 'a target easier than testnet allows is refused')
})

test('the real Equihash solution is accepted; any change to header or solution is refused', () => {
  const header = hexToBytes(node.header)
  assert.equal(header.length, 1487)
  assert.ok(validSolution(header))
  for (const at of [0, 50, 100, 139, 141, 143, 700, 1486]) {
    const bad = header.slice()
    bad[at] ^= 1
    assert.ok(!validSolution(bad), `byte ${at}`)
  }
  assert.ok(!validSolution(header.slice(0, -1)))
  // The same indices in another order: swap the two 672-byte halves (256 indices of 21 bits each).
  const swapped = header.slice()
  swapped.set(header.slice(815, 1487), 143)
  swapped.set(header.slice(143, 815), 815)
  assert.ok(!validSolution(swapped))
})

test('the real payment passes all five rows', async () => {
  const out = await check()
  assert.deepEqual(out.rows.map((x) => x.id), ['node', 'header', 'work', 'depth', 'output'])
  assert.ok(out.ok)
  assert.equal(out.facts.cmx, compact.txs.find((t) => t.txid === fx.txid)[r.pool][r.index].cmx)
})

test('a forged answer from either source is caught', async () => {
  const other = { ...compact, hash: flip(compact.hash, 10) }
  assert.deepEqual(await failed({ compact: other }), ['node', 'header'])
  assert.deepEqual(await failed({ node: { ...node, header: flip(node.header, 300) } }), ['header', 'work'])
  assert.deepEqual(await failed({ node: { ...node, txids: [node.txids[0]] } }), ['node', 'header'])
  assert.deepEqual(await failed({ node: { ...node, txids: [flip(node.txids[0], 0), node.txids[1]] } }), ['header'])
})

test('the commitment must be the one at the disclosed position', async () => {
  assert.deepEqual(await failed({ index: r.index ^ 1 }), ['output'])
  assert.deepEqual(await failed({ pool: r.pool === 'ironwood' ? 'orchard' : 'ironwood' }), ['output'])
  assert.deepEqual(await failed({ opens: () => true }), ['output'])
})

test('too shallow fails, and a silent full node is reported as unavailable, not as a pass', async () => {
  assert.deepEqual(await failed({ minConfirmations: node.confirmations + 1 }), ['depth'])
  const out = await check({ node: null, nodeError: 'rate limited' })
  assert.equal(out.ok, false)
  assert.equal(out.rows.find((x) => x.id === 'node').unavailable, true)
})

test('a dead server is named, with a next step, and the depth row explains a difference of one', async () => {
  await assert.rejects(rpc('http://127.0.0.1:1', 'getblock', []), /Zcash full node \(the second source\).*wait a minute/)
  await assert.rejects(getTransaction('http://127.0.0.1:1', fx.txid), /lightwalletd.*could not be reached.*wait a minute/)
  const out = await check()
  assert.match(out.rows.find((x) => x.id === 'depth').detail, /difference of one from the lightwalletd count/)
  const silent = await check({ node: null, nodeError: 'the Zcash full node (the second source) is rate limited' })
  assert.match(silent.rows.find((x) => x.id === 'node').detail, /^not cross-checked: the Zcash full node/)
})
