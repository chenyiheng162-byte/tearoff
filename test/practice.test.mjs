// The practice chain (web/practice/): the contracts of this repository in a JavaScript EVM, with the real BNB Attestation
// Service read from a public BSC testnet node, and the real Zcash payment. No anvil, nothing sent.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createPublicClient, createTestClient, createWalletClient, custom, parseUnits } from 'viem'
import { TESTNET_RPC, chainFor, compile } from '../scripts/chain.mjs'
import { practiceSetup } from '../scripts/practice.mjs'
import { openPractice } from '../web/practice/index.js'
import { BACKSTOP_ABI, STATES, buildProof } from '../web/backstop.js'
import { claimKey, decodeReceipt, parseMemo } from '../web/protocol.js'

const json = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'))
const setup = json('../web/practice.json')
const fx = json('../fixtures/payment.json')
const { node } = json('../fixtures/onchain.json')
const receipt = decodeReceipt(fx.receipt)
const payee = parseMemo(fx.memo).payee
const anyone = '0x000000000000000000000000000000000000bEEF'
const { pool, token } = compile()

/** A fresh practice chain and the calls the page makes on it. */
async function start() {
  const { chain, deployment: d } = await openPractice(setup, TESTNET_RPC)
  const on = { chain: chainFor('http://practice.invalid'), transport: custom(chain, { retryCount: 0 }) }
  const pub = createPublicClient({ ...on, pollingInterval: 20 })
  const write = async (account, address, abi, functionName, args) => {
    await pub.simulateContract({ address, abi, functionName, args, account })
    return pub.waitForTransactionReceipt({ hash: await createWalletClient({ ...on, account }).writeContract({ address, abi, functionName, args }) })
  }
  return { d, pub, test: createTestClient({ ...on, mode: 'anvil' }), write,
    reimburse: (account, key) => write(account, d.pool, pool.abi, 'reimburse', [key, payee, 400_000n, `0x${'00'.repeat(32)}`]),
    backstop: (functionName, args, account = anyone) => write(account, d.backstop.address, BACKSTOP_ABI, functionName, args),
    claim: async (key) => STATES[(await pub.readContract({ address: d.backstop.address, abi: BACKSTOP_ABI, functionName: 'claims', args: [key] }))[2]],
    paid: () => pub.readContract({ address: d.token, abi: token.abi, functionName: 'balanceOf', args: [payee] }) }
}
let key, proof
before(async () => {
  key = await claimKey(receipt)
  proof = await buildProof({ receipt, raw: fx.raw ?? fx.tx, node })
})

test('practice.json is what the contracts compile to, at the addresses of the public deployment', () => {
  assert.deepEqual(setup, practiceSetup())
  const real = json('../web/deployment.testnet.json')
  for (const k of ['pool', 'token', 'bas', 'schema', 'treasurer', 'tokensPerZec', 'maxPerClaim']) assert.equal(setup.deployment[k], real[k], k)
})

test('treasurer pays once: real BAS record, second claim and strangers refused', async () => {
  const c = await start()
  assert.equal(await c.pub.readContract({ address: c.d.pool, abi: pool.abi, functionName: 'recordCount' }), 0n, 'the public pool\'s ledger must not show through')
  await assert.rejects(c.reimburse(anyone, key), /NotTreasurer/)
  assert.equal((await c.reimburse(c.d.treasurer, key)).status, 'success')
  assert.equal(await c.paid(), parseUnits('0.4', 6))
  assert.ok(BigInt(await c.pub.readContract({ address: c.d.pool, abi: pool.abi, functionName: 'claimed', args: [key] })) > 0n)
  await assert.rejects(c.reimburse(c.d.treasurer, key), /AlreadyClaimed/)
  await assert.rejects(c.backstop('open', [proof, 0n]), /AlreadyClaimed/)
})

test('treasurer silent: the contract checks the Zcash block, waits, pays once', async () => {
  const c = await start()
  await assert.rejects(c.backstop('open', [{ ...proof, ock: `0x${'11'.repeat(32)}` }, 0n]), /KeyDoesNotOpen/)
  await c.backstop('open', [proof, 0n])
  assert.equal(await c.claim(key), 'waiting')
  await assert.rejects(c.backstop('pay', [key]), /TooEarly/)
  await c.test.increaseTime({ seconds: c.d.backstop.objectionPeriod })
  await c.test.mine({ blocks: 1 })
  await c.backstop('pay', [key])
  assert.equal(await c.claim(key), 'paid')
  assert.equal(await c.paid(), parseUnits('0.4', 6))
  await assert.rejects(c.backstop('pay', [key]), /NotWaiting/)
})

test('the treasurer objects in time; nobody else can', async () => {
  const c = await start()
  await c.backstop('open', [proof, 0n])
  await assert.rejects(c.backstop('object', [key, 'no']), /NotTreasurer/)
  await c.backstop('object', [key, 'Not an agreed expense'], c.d.treasurer)
  assert.equal(await c.claim(key), 'objected')
})

test('the block kept with the page is the one the public full node gave', () => {
  const { height, ...saved } = json('../web/saved-block.json')
  assert.equal(height, 4778785)
  assert.deepEqual(saved, { hash: node.hash, txids: node.txids, header: node.header })
})
