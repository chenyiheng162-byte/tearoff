// The WebAssembly core against a REAL Zcash testnet transaction (fixtures/payment.json).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadCore } from '../web/core.js'
import { decodeReceipt, encodeReceipt, parseMemo } from '../web/protocol.js'

const read = (p) => readFileSync(new URL(p, import.meta.url))
const fx = JSON.parse(read('../fixtures/payment.json'))
const config = JSON.parse(read('../web/config.json'))
const core = await loadCore(read('../web/tearoff.wasm'))
const r = decodeReceipt(fx.receipt)
const open = (o = {}) => core({ op: 'open', tx: fx.raw, pool: r.pool, index: r.index, ock: r.ock, ...o })

test('the one-output key opens the merchant payment: amount, receiver, memo, txid', () => {
  const out = open()
  assert.equal(out.txid, fx.txid)
  assert.equal(out.zatoshi, '1000000')
  assert.equal(out.receiver, core({ op: 'receiver', address: config.merchants[0].address }).receiver)
  assert.equal(out.memo, fx.memo)
  assert.ok(parseMemo(out.memo))
})

test('the same key opens no other output of the transaction', () => {
  for (let index = 0; index < 4; index++) {
    if (index !== r.index) assert.throws(() => open({ index }), /does not open|no such output/)
  }
})

test('a changed key, or a changed transaction, is rejected', () => {
  const flipped = r.ock.slice(0, -1) + (r.ock.endsWith('0') ? '1' : '0')
  assert.throws(() => open({ ock: flipped }), /does not open/)
  // Flip one byte at a few positions: it must fail to parse, fail to open, or change the txid.
  for (const at of [200, fx.raw.length / 4, fx.raw.length / 2 - 2].map((x) => Math.floor(x) & ~1)) {
    const byte = (parseInt(fx.raw.slice(at, at + 2), 16) ^ 1).toString(16).padStart(2, '0')
    let out
    try {
      out = open({ tx: fx.raw.slice(0, at) + byte + fx.raw.slice(at + 2) })
    } catch {
      continue
    }
    // Bytes outside the txid commitment (proofs, signatures) may change without changing the payment.
    assert.ok(out.txid !== fx.txid || (out.zatoshi === '1000000' && out.memo === fx.memo))
  }
})

test('mainnet or garbage input is refused', () => {
  assert.throws(() => open({ pool: 'sapling' }))
  assert.throws(() => core({ op: 'open', tx: '00', pool: 'ironwood', index: 0, ock: r.ock }), /cannot parse/)
  assert.throws(() => core({ op: 'disclose', tx: fx.raw, ufvk: 'uview1notatestkey' }), /viewing key|testnet/)
})

test('the published throwaway viewing key re-derives the example receipt (the payer path)', () => {
  const example = JSON.parse(read('../web/example.json'))
  const { outputs } = core({ op: 'disclose', tx: fx.raw, ufvk: example.ufvk })
  const [paid] = outputs.filter((o) => !o.change)
  assert.equal(example.receipt, encodeReceipt({ txid: example.txid, ...paid }))
})
