// Pool rules, run against a local anvil fork of BSC testnet with the real BNB Attestation Service.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createPublicClient, createWalletClient, createTestClient, http, parseUnits, getContractAddress, decodeAbiParameters, parseAbiParameters, parseAbi } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { reimburseExample } from '../scripts/reimburse.mjs'
import { startFork, deploy, compile, chainFor, BAS } from '../scripts/chain.mjs'
import { claimKey, commitment, quote, checks, memoFor, parseMemo, encodeReceipt, decodeReceipt } from '../web/protocol.js'

const merchant = { label: 'Test hosting', receiver: '11'.repeat(43) }
const payee = privateKeyToAccount(generatePrivateKey()).address
const out = { txid: 'ab'.repeat(32), pool: 'ironwood', index: 0, ock: 'cd'.repeat(32) }
const seen = { zatoshi: '1000000', receiver: merchant.receiver }
let fork, d, pub, treasurer, stranger
const { pool, token } = compile()

before(async () => {
  fork = await startFork(8546)
  treasurer = privateKeyToAccount(generatePrivateKey())
  stranger = privateKeyToAccount(generatePrivateKey())
  d = await deploy({ rpc: fork.rpc, account: treasurer, local: true })
  const chain = chainFor(fork.rpc)
  pub = createPublicClient({ chain, transport: http(fork.rpc) })
  await createTestClient({ chain, mode: 'anvil', transport: http(fork.rpc) }).setBalance({ address: stranger.address, value: parseUnits('1', 18) })
})
after(() => fork?.stop())

const claim = async (account, { key, to = payee, amount = 400_000n, c = '0x' + '00'.repeat(32) }) => {
  const chain = chainFor(fork.rpc)
  const wallet = createWalletClient({ chain, transport: http(fork.rpc), account })
  const args = [key, to, amount, c]
  await pub.simulateContract({ address: d.pool, abi: pool.abi, functionName: 'reimburse', args, account })
  const hash = await wallet.writeContract({ address: d.pool, abi: pool.abi, functionName: 'reimburse', args })
  return pub.waitForTransactionReceipt({ hash })
}
const balance = (who) => pub.readContract({ address: d.token, abi: token.abi, functionName: 'balanceOf', args: [who] })
const read = (functionName, args) => pub.readContract({ address: d.pool, abi: pool.abi, functionName, args })

test('treasurer reimburses once; the BAS record holds a commitment, not the ZEC amount or merchant', async () => {
  const key = await claimKey(out)
  assert.equal(quote(seen.zatoshi, d.tokensPerZec), parseUnits('0.4', 6))
  const receipt = await claim(treasurer, { key, c: await commitment(out, seen) })
  assert.equal(receipt.status, 'success')
  assert.equal(await balance(payee), parseUnits('0.4', 6))
  const uid = await read('claimed', [key])
  assert.equal(await read('records', [0n]), uid)
  const bas = parseAbi(['function getAttestation(bytes32) view returns ((bytes32 uid,bytes32 schema,uint64 time,uint64 expirationTime,uint64 revocationTime,bytes32 refUID,address recipient,address attester,bool revocable,bytes data))'])
  const a = await pub.readContract({ address: BAS, abi: bas, functionName: 'getAttestation', args: [uid] })
  assert.equal(a.attester.toLowerCase(), d.pool.toLowerCase())
  assert.equal(a.recipient, payee)
  assert.equal(a.schema, d.schema)
  const [k, p, amount, c] = decodeAbiParameters(parseAbiParameters('bytes32,address,uint256,bytes32'), a.data)
  assert.deepEqual([k, p, amount, c], [key, payee, parseUnits('0.4', 6), await commitment(out, seen)])
  const published = receipt.logs.map((l) => l.data + l.topics.join('')).join('') + a.data
  assert.ok(!published.includes(merchant.receiver.slice(0, 40)) && !published.includes(out.txid))
})

test('the same Zcash output cannot be claimed twice, whoever derives the key', async () => {
  // Nothing secret or browser-local goes into the key: a second treasurer client gets the same one.
  await assert.rejects(claim(treasurer, { key: await claimKey({ ...out }) }), /AlreadyClaimed/)
  assert.equal(await balance(payee), parseUnits('0.4', 6))
})

test('pool rules: only the treasurer, the cap, a real payee', async () => {
  const key = await claimKey({ ...out, index: 1 })
  await assert.rejects(claim(stranger, { key }), /NotTreasurer/)
  await assert.rejects(claim(treasurer, { key, amount: parseUnits('101', 6) }), /BadAmount/)
  await assert.rejects(claim(treasurer, { key, amount: 0n }), /BadAmount/)
  await assert.rejects(claim(treasurer, { key, to: '0x' + '00'.repeat(20) }), /BadAmount/)
})

test('claim keys differ per output and need the one-output key; commitments bind amount and merchant', async () => {
  const a = await claimKey(out)
  assert.notEqual(a, await claimKey({ ...out, index: 1 }))
  assert.notEqual(a, await claimKey({ ...out, ock: 'ef'.repeat(32) }))
  const c = await commitment(out, seen)
  assert.notEqual(c, await commitment(out, { ...seen, zatoshi: '1000001' }))
  assert.notEqual(c, await commitment(out, { ...seen, receiver: '22'.repeat(43) }))
})

test('running deploy again keeps the addresses and the funds', async () => {
  const again = await deploy({ rpc: fork.rpc, account: treasurer, local: true })
  assert.equal(again.pool, d.pool)
  assert.equal(again.token, d.token)
  assert.deepEqual(again.txs, {})
})

test('a deploy that stopped after the token resumes at the same pool address', async () => {
  const account = privateKeyToAccount(generatePrivateKey())
  const chain = chainFor(fork.rpc)
  await createTestClient({ chain, mode: 'anvil', transport: http(fork.rpc) }).setBalance({ address: account.address, value: parseUnits('1', 18) })
  const wallet = createWalletClient({ chain, transport: http(fork.rpc), account })
  await pub.waitForTransactionReceipt({ hash: await wallet.deployContract({ abi: token.abi, bytecode: token.bytecode }) })
  const resumed = await deploy({ rpc: fork.rpc, account })
  assert.equal(resumed.pool, getContractAddress({ from: account.address, nonce: 1n }))
  assert.ok(resumed.txs.deployPool && !resumed.txs.deployToken)
})

test('the deploy script pays the real example once; running it again pays nothing', async () => {
  const { demoTreasurer } = JSON.parse(readFileSync(new URL('../web/config.json', import.meta.url), 'utf8'))
  const demo = await deploy({ rpc: fork.rpc, account: demoTreasurer, local: true })
  const run = (reimbursement) => reimburseExample({ rpc: fork.rpc, account: demoTreasurer, deployment: { ...demo, reimbursement } })
  const first = await run()
  assert.ok(first.tx && BigInt(first.attestation) > 0n)
  assert.deepEqual(await run(first), first)
  assert.equal(await pub.readContract({ address: demo.pool, abi: pool.abi, functionName: 'recordCount' }), 1n)
})

test('receipt and memo parsing, and the checks a treasurer relies on', () => {
  const receipt = { ...out }
  assert.deepEqual(decodeReceipt(encodeReceipt(receipt)), receipt)
  assert.throws(() => decodeReceipt('tearoff1.nope'), /nothing before or after/)
  // Nothing may ride along: a receipt found inside other text, or with one hex character too many, is refused.
  assert.throws(() => decodeReceipt(`hello ${encodeReceipt(receipt)}`), /nothing before or after/)
  assert.throws(() => decodeReceipt(`${encodeReceipt(receipt)}a`), /nothing before or after/)
  assert.throws(() => decodeReceipt(`https://x/#r=${encodeReceipt(receipt)}`), /nothing before or after/)
  assert.throws(() => decodeReceipt(encodeReceipt(receipt).toUpperCase()), /lower-case/)
  assert.equal(parseMemo('invoice 7'), null)
  const opened = { txid: out.txid, receiver: merchant.receiver, memo: memoFor(d.pool, payee) }
  const input = { receipt, opened, height: 100, tip: 102, deployment: d, merchants: [merchant] }
  assert.equal(checks(input).ok, true)
  const undeployed = checks({ ...input, deployment: {} }).rows.find((r) => r.id === 'memo')
  assert.deepEqual([undeployed.ok, undeployed.na], [false, true])
  assert.equal(checks({ ...input, height: 0 }).ok, false)
  assert.equal(checks({ ...input, opened: { ...opened, receiver: '33'.repeat(43) } }).ok, false)
  assert.equal(checks({ ...input, opened: { ...opened, memo: memoFor(payee, payee) } }).ok, false)
  assert.equal(checks({ ...input, opened: { ...opened, txid: 'ee'.repeat(32) } }).ok, false)
})
