// Pool rules, run against a local anvil fork of BSC testnet with the real BNB Attestation Service.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createPublicClient, createWalletClient, createTestClient, http, parseUnits, decodeAbiParameters, parseAbiParameters, parseAbi } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { startFork, deploy, compile, chainFor, merchantHash, BAS } from '../scripts/chain.mjs'
import { claimKey, checks, memoFor, parseMemo, encodeReceipt, decodeReceipt } from '../web/protocol.js'

const merchant = { label: 'Test hosting', receiver: '11'.repeat(43) }
const payee = privateKeyToAccount(generatePrivateKey()).address
const secret = new Uint8Array(32).fill(7)
const out = { txid: 'ab'.repeat(32), pool: 'ironwood', index: 0 }
let fork, d, pub, treasurer, stranger
const { pool, token } = compile()

before(async () => {
  fork = await startFork(8546)
  treasurer = privateKeyToAccount(generatePrivateKey())
  stranger = privateKeyToAccount(generatePrivateKey())
  d = await deploy({ rpc: fork.rpc, account: treasurer, merchants: [merchant], local: true })
  const chain = chainFor(fork.rpc)
  pub = createPublicClient({ chain, transport: http(fork.rpc) })
  await createTestClient({ chain, mode: 'anvil', transport: http(fork.rpc) }).setBalance({ address: stranger.address, value: parseUnits('1', 18) })
})
after(() => fork?.stop())

const claim = async (account, { key, to = payee, zatoshi = 1_000_000n, m = merchantHash(merchant.receiver) }) => {
  const chain = chainFor(fork.rpc)
  const wallet = createWalletClient({ chain, transport: http(fork.rpc), account })
  const args = [key, to, zatoshi, m]
  await pub.simulateContract({ address: d.pool, abi: pool.abi, functionName: 'reimburse', args, account })
  const hash = await wallet.writeContract({ address: d.pool, abi: pool.abi, functionName: 'reimburse', args })
  return pub.waitForTransactionReceipt({ hash })
}
const balance = (who) => pub.readContract({ address: d.token, abi: token.abi, functionName: 'balanceOf', args: [who] })
const read = (functionName, args) => pub.readContract({ address: d.pool, abi: pool.abi, functionName, args })

test('treasurer reimburses once; 0.01 TAZ at 40 tUSD/ZEC is 0.4 tUSD', async () => {
  const key = await claimKey(secret, out)
  assert.equal((await claim(treasurer, { key })).status, 'success')
  assert.equal(await balance(payee), parseUnits('0.4', 6))
  const uid = await read('claimed', [key])
  const bas = parseAbi(['function getAttestation(bytes32) view returns ((bytes32 uid,bytes32 schema,uint64 time,uint64 expirationTime,uint64 revocationTime,bytes32 refUID,address recipient,address attester,bool revocable,bytes data))'])
  const a = await pub.readContract({ address: BAS, abi: bas, functionName: 'getAttestation', args: [uid] })
  assert.equal(a.attester.toLowerCase(), d.pool.toLowerCase())
  assert.equal(a.recipient, payee)
  assert.equal(a.schema, d.schema)
  const [k, p, z, amount] = decodeAbiParameters(parseAbiParameters('bytes32,address,uint64,uint256,bytes32'), a.data)
  assert.deepEqual([k, p, z, amount], [key, payee, 1_000_000n, parseUnits('0.4', 6)])
})

test('the same Zcash output cannot be claimed twice', async () => {
  await assert.rejects(claim(treasurer, { key: await claimKey(secret, out) }), /AlreadyClaimed/)
  assert.equal(await balance(payee), parseUnits('0.4', 6))
})

test('pool rules: only the treasurer, listed merchants, the cap', async () => {
  const key = await claimKey(secret, { ...out, index: 1 })
  await assert.rejects(claim(stranger, { key }), /NotTreasurer/)
  await assert.rejects(claim(treasurer, { key, m: merchantHash('22'.repeat(43)) }), /MerchantNotAllowed/)
  await assert.rejects(claim(treasurer, { key, zatoshi: 300_000_000n }), /BadAmount/)
  await assert.rejects(claim(treasurer, { key, zatoshi: 0n }), /BadAmount/)
})

test('claim keys differ per output and per secret', async () => {
  const a = await claimKey(secret, out)
  assert.notEqual(a, await claimKey(secret, { ...out, index: 1 }))
  assert.notEqual(a, await claimKey(new Uint8Array(32).fill(8), out))
})

test('receipt and memo parsing, and the checks a treasurer relies on', () => {
  const receipt = { ...out, ock: 'cd'.repeat(32) }
  assert.deepEqual(decodeReceipt(`https://x/#r=${encodeReceipt(receipt)}`), receipt)
  assert.throws(() => decodeReceipt('tearoff1.nope'))
  assert.equal(parseMemo('invoice 7'), null)
  const opened = { txid: out.txid, receiver: merchant.receiver, memo: memoFor(d.pool, payee) }
  const input = { receipt, opened, height: 100, tip: 102, deployment: d, merchants: [merchant] }
  assert.equal(checks(input).ok, true)
  assert.equal(checks({ ...input, height: 0 }).ok, false)
  assert.equal(checks({ ...input, opened: { ...opened, receiver: '33'.repeat(43) } }).ok, false)
  assert.equal(checks({ ...input, opened: { ...opened, memo: memoFor(payee, payee) } }).ok, false)
  assert.equal(checks({ ...input, opened: { ...opened, txid: 'ee'.repeat(32) } }).ok, false)
})
