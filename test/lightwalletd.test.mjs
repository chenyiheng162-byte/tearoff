// A server that fails part way must read as "could not check", never as a verdict on the receipt.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { firstMessage, latestHeight } from '../web/lightwalletd.js'

const answering = async (reply, run) => {
  const real = globalThis.fetch
  globalThis.fetch = reply
  try { return await run() } finally { globalThis.fetch = real }
}
const frame = (length, ...body) => new Uint8Array([0, 0, 0, 0, length, ...body])
const ok = (arrayBuffer) => ({ ok: true, headers: new Headers(), arrayBuffer })

test('a reply cut off while it is read names lightwalletd, so the page says it could not check', async () => {
  const cut = async () => ok(async () => { throw new TypeError('network error') })
  await answering(cut, () => assert.rejects(latestHeight('http://lwd'), /lightwalletd .*could not be reached \(network error\)/))
})

test('a reply shorter than its own length is refused, not parsed', () => {
  assert.throws(() => firstMessage(frame(9, 0x08, 0x01)), /lightwalletd .*incomplete/)
  assert.deepEqual([...firstMessage(frame(2, 0x08, 0x01))], [0x08, 0x01])
})

test('a request has a time limit', async () => {
  let signal
  const reply = async (url, init) => { signal = init.signal; return ok(async () => frame(2, 0x08, 0x05).buffer) }
  assert.equal(await answering(reply, () => latestHeight('http://lwd')), 5)
  assert.ok(signal instanceof AbortSignal)
})
