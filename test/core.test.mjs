// The WebAssembly core against a REAL Zcash testnet transaction (fixtures/payment.json).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CSV_COLUMNS, csvCell, markDuplicates, splitReceipts, toCsv, totals } from '../web/batch.js'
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

test('batch: a paste is split per receipt, repeats count once, and only passing receipts are summed', () => {
  assert.deepEqual(splitReceipts(`\n ${fx.receipt} ${fx.receipt}\r\nnot one\n\nhosting: ${fx.receipt}\n`),
    [{ line: 2, text: fx.receipt }, { line: 2, text: fx.receipt }, { line: 3, text: 'not one' }, { line: 5, text: fx.receipt }])
  const row = (line, status) => ({ line, status, txid: r.txid, pool: r.pool, index: r.index, zatoshi: '1000000', tusd: 400000n })
  const rows = markDuplicates([row(1, 'rejected'), row(2, 'valid'), row(3, 'valid')])
  assert.deepEqual(rows.map((x) => x.status), ['rejected', 'valid', 'duplicate'])
  assert.equal(rows[2].reason, 'same payment as line 2')
  const t = totals(rows)
  assert.deepEqual([t.zatoshi, t.tusd, t.dueTusd, t.valid, t.duplicate, t.rejected], [1000000n, 400000n, 400000n, 1, 1, 1])
})

test('batch: the CSV quotes every cell and defuses cells that start like a formula', () => {
  for (const s of ['=1+1', '+1', '-1', '@SUM(A1)', '\t=1', '\r=1', '\n=1']) assert.equal(csvCell(s), `"'${s}"`)
  assert.equal(csvCell('a "b", =c'), '"a ""b"", =c"')
  assert.equal(csvCell(undefined), '""')
  const csv = toCsv([{ line: 1, memo: '=HYPERLINK("x")', merchant: '@shop' }])
  assert.equal(csv.split('\r\n')[0], CSV_COLUMNS.map((c) => `"${c}"`).join(','))
  assert.ok(csv.includes(`"'@shop","'=HYPERLINK(""x"")"`))
  const counted = toCsv(['valid', 'reimbursed', 'duplicate', 'rejected', 'unchecked'].map((status) => ({ status, amount_taz: '0.01', amount_tusd: '0.4' })))
    .trim().split('\r\n').slice(1).map((l) => l.split(',').slice(CSV_COLUMNS.indexOf('counted_taz')).slice(0, 2).join())
  assert.deepEqual(counted, ['"0.01","0.4"', '"0.01","0.4"', '"",""', '"",""', '"",""'])
})
