// The chain cross-check against saved real answers (fixtures/onchain.json); no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadCore } from '../web/core.js'
import { hexToBytes, parseCompactBlock } from '../web/lightwalletd.js'
import { crossCheck, headerFields, headerHash, meetsTarget, merkleRoot } from '../web/onchain.js'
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
})

test('the real payment passes all four rows', async () => {
  const out = await check()
  assert.deepEqual(out.rows.map((x) => x.id), ['node', 'header', 'depth', 'output'])
  assert.ok(out.ok)
  assert.equal(out.facts.cmx, compact.txs.find((t) => t.txid === fx.txid)[r.pool][r.index].cmx)
})

test('a forged answer from either source is caught', async () => {
  const other = { ...compact, hash: flip(compact.hash, 10) }
  assert.deepEqual(await failed({ compact: other }), ['node', 'header'])
  assert.deepEqual(await failed({ node: { ...node, header: flip(node.header, 300) } }), ['header'])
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
