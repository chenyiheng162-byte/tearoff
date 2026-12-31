// The on-chain Zcash check, on a plain local chain (no fork, no network): the real testnet payment and
// block from fixtures/, then the same bytes with one thing wrong at a time.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, encodeDeployData, http, keccak256, parseUnits, toFunctionSelector, toHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { ROOT, chainFor, compile, compileBackstop, deployBackstop, MAX_PER_CLAIM, TOKENS_PER_ZEC } from '../scripts/chain.mjs'
import { receiverPoints, sinsemillaS } from '../scripts/pallas.mjs'
import { BACKSTOP_ABI as abi, buildProof } from '../web/backstop.js'
import { claimKey, decodeReceipt, parseMemo } from '../web/protocol.js'

const read = (f) => JSON.parse(readFileSync(join(ROOT, f), 'utf8'))
const payment = read('fixtures/payment.json')
const { node } = read('fixtures/onchain.json')
const receipt = decodeReceipt(payment.receipt)
const { pool, payee } = parseMemo(payment.memo)
// anvil's published development keys, worthless anywhere else.
const treasurer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')
const stranger = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const PORT = 8571, rpc = `http://127.0.0.1:${PORT}`, chain = chainFor(rpc), DAY = 86400
const pub = createPublicClient({ chain, transport: http(rpc, { timeout: 60_000 }) })
const anvil = createTestClient({ chain, mode: 'anvil', transport: http(rpc) })
const as = (account) => createWalletClient({ chain, account, transport: http(rpc) })

let child, token, backstop, proof, key, clean, parts, receiver, verifier
const contracts = compile()

before(async () => {
  child = spawn(process.execPath, [join(ROOT, 'node_modules/@foundry-rs/anvil/bin.mjs'), '--port', String(PORT), '--chain-id', '97', '--hardfork', 'cancun', '--silent'], { stdio: ['ignore', 'ignore', 'inherit'] })
  for (let i = 0; ; i++) {
    try { await pub.getBlockNumber(); break } catch (e) { if (i > 240) throw e; await new Promise((r) => setTimeout(r, 250)) }
  }
  const deploy = async (c, args) => (await pub.waitForTransactionReceipt({ hash: await as(treasurer).deployContract({ ...c, args }) })).contractAddress
  token = await deploy(contracts.token, [])
  // The real memo names the public pool, so the same pool code is placed at that address here.
  const zero = `0x${'0'.repeat(40)}`
  const copy = await deploy(contracts.pool, [token, zero, `0x${'0'.repeat(64)}`, TOKENS_PER_ZEC, MAX_PER_CLAIM])
  await anvil.setCode({ address: pool, bytecode: await pub.getCode({ address: copy }) })
  const receivers = [receiverPoints(payment.receiver), { ...receiverPoints(payment.receiver), d: `0x${'11'.repeat(11)}` }]
  receivers.push({ ...receivers[0], pkX: receivers[0].gX, pkY: receivers[0].gY })
  receiver = receivers[0]
  const d = await deployBackstop({ rpc, account: treasurer, deployment: { pool, token }, receivers, objectionPeriod: DAY })
  backstop = d.address
  verifier = d.verifier
  const done = await Promise.all(Object.values(d.txs).map((hash) => pub.getTransactionReceipt({ hash })))
  parts = done.slice(0, 3).map((r) => r.contractAddress)
  console.log(`gas to deploy everything: ${done.reduce((n, r) => n + r.gasUsed, 0n)}`)
  proof = await buildProof({ receipt, raw: payment.raw, node })
  key = await claimKey(receipt)
  clean = await anvil.snapshot()
}, { timeout: 280_000 })
after(() => child?.kill('SIGTERM'))

const check = (p = proof, merchant = 0n) => pub.readContract({ address: backstop, abi, functionName: 'check', args: [p, merchant] })
const send = async (account, functionName, args) => {
  const { request } = await pub.simulateContract({ address: backstop, abi, functionName, args, account })
  const r = await pub.waitForTransactionReceipt({ hash: await as(account).writeContract(request) })
  assert.equal(r.status, 'success')
  return r
}
const refuses = (promise, name) => assert.rejects(promise, (e) => {
  assert.ok(String(e).includes(name), `expected ${name}, got ${String(e).slice(0, 300)}`)
  return true
})
const fresh = async () => { await anvil.revert({ id: clean }); clean = await anvil.snapshot() }
const balance = (who) => pub.readContract({ address: token, abi: contracts.token.abi, functionName: 'balanceOf', args: [who] })
const claim = async () => {
  const [to, payableAt, state, amount] = await pub.readContract({ address: backstop, abi, functionName: 'claims', args: [key] })
  return { to, payableAt, state, amount }
}
const flip = (hex, byte) => {
  const at = 2 + byte * 2
  return hex.slice(0, at) + (parseInt(hex.slice(at, at + 2), 16) ^ 1).toString(16).padStart(2, '0') + hex.slice(at + 2)
}

test('the contract reads the real shielded payment by itself', async () => {
  const [claimed, to, amount, seen] = await check()
  assert.equal(claimed, key, 'same claim key as the page')
  assert.equal(to.toLowerCase(), payee.toLowerCase())
  assert.equal(seen.zatoshi, BigInt(payment.zatoshi))
  assert.equal(amount, (BigInt(payment.zatoshi) * TOKENS_PER_ZEC) / 100_000_000n)
  assert.equal(seen.txid, `0x${payment.txid}`)
  assert.equal(seen.blockHash, `0x${node.hash}`)
  assert.equal(Buffer.from(seen.memo.slice(2), 'hex').toString().replace(/\0+$/, ''), payment.memo)
  const gas = await pub.estimateContractGas({ address: backstop, abi, functionName: 'open', args: [proof, 0n], account: stranger })
  console.log(`gas to open a claim: ${gas}`)
  assert.ok(gas < 10_000_000n)
})

test('one wrong byte anywhere is refused', async () => {
  const at = receipt.index * 820
  const change = (o) => check({ ...proof, ...o })
  await refuses(change({ header: flip(proof.header, 60) }), 'NotEnoughWork')
  await refuses(change({ header: flip(proof.header, 141) }), 'BadHeader')
  await refuses(change({ branch: [flip(proof.branch[0], 0)] }), 'NotInBlock')
  await refuses(change({ position: proof.position ^ 1n }), 'NotInBlock')
  await refuses(change({ position: proof.position + 2n }), 'NotInBlock')
  await refuses(change({ txHead: flip(proof.txHead, 0) }), 'BadTransaction')
  await refuses(change({ txHead: flip(proof.txHead, 17) }), 'NotInBlock')
  await refuses(change({ saplingDigest: flip(proof.saplingDigest, 3) }), 'NotInBlock')
  await refuses(change({ tail: flip(proof.tail, 0) }), 'NotInBlock')
  await refuses(change({ output: 2n }), 'BadTransaction')
  await refuses(change({ actions: proof.actions.slice(0, -2) }), 'BadTransaction')
  // cv, nullifier, rk, cmx, epk, note, memo, note tag, out ciphertext
  for (const byte of [0, 40, 70, 100, 130, 165, 300, 735, 760]) await refuses(change({ actions: flip(proof.actions, at + byte) }), 'NotInBlock')
  await refuses(change({ ock: flip(proof.ock, 31) }), 'KeyDoesNotOpen')
  await refuses(change({ output: BigInt(receipt.index ^ 1) }), 'KeyDoesNotOpen')
  await refuses(check(proof, 1n), 'OtherReceiver')
  await refuses(check(proof, 2n), 'OtherReceiver')
})

test('the verifier is built only from the committed table, in order', async () => {
  const { verifier: contract } = compileBackstop()
  for (const args of [[parts[1], parts[0], parts[2]], [parts[0], parts[1], token]]) {
    // BadTable() is all the constructor says, so its four bytes are what comes back.
    await refuses(pub.call({ data: encodeDeployData({ ...contract, args }) }), toFunctionSelector('BadTable()'))
  }
})

test('a header with an impossible target, or without a real Equihash solution, is refused', async () => {
  const { verifier: contract } = compileBackstop()
  const open = (header) => pub.readContract({ address: verifier, abi: contract.abi, functionName: 'open', args: [{ ...proof, header }, receiver, 2n ** 256n - 1n] })
  const withBits = (bits) => {
    const h = Buffer.from(proof.header.slice(2), 'hex')
    h.writeUInt32LE(bits, 104)
    return h
  }
  // sign bit set, exponent too large, exponent too small
  for (const bits of [0x20800000, 0x21000001, 0x03000001]) await refuses(open(toHex(withBits(bits))), 'BadHeader')
  // The easiest target there is, so the work check passes and only the solution is left to refuse it.
  const easy = withBits(0x207fffff)
  const sha = (b) => createHash('sha256').update(b).digest()
  while (BigInt(`0x${sha(sha(easy)).reverse().toString('hex')}`) > 0x7fffffn << 232n) easy[easy.length - 1]++
  await refuses(open(toHex(easy)), 'BadEquihash')
})

test('an encrypted note that lies about the amount does not match the note commitment', async () => {
  const { harness } = compileBackstop({ harness: true })
  const hash = await as(treasurer).deployContract({ ...harness, args: parts })
  const { contractAddress: address } = await pub.waitForTransactionReceipt({ hash })
  const action = `0x${proof.actions.slice(2 + receipt.index * 1640, 2 + (receipt.index + 1) * 1640)}`
  const commits = (to, extra) => pub.readContract({ address, abi: harness.abi, functionName: 'commits', args: [action, proof.ock, to, extra] })
  assert.equal(await commits(receiver, 0n), true)
  assert.equal(await commits(receiver, 1n), false)
  assert.equal(await commits({ ...receiver, gX: receiver.pkX, gY: receiver.pkY }, 0n), false)

  // And the opening itself refuses when what was mined does not commit to what the note says.
  const opened = (a) => pub.readContract({ address, abi: harness.abi, functionName: 'openOutput', args: [a, proof.ock, receiver] })
  assert.equal((await opened(action))[0], BigInt(payment.zatoshi))
  await refuses(opened(flip(action, 40)), 'CommitmentMismatch') // another nullifier
  await refuses(opened(flip(action, 100)), 'CommitmentMismatch') // another note commitment
})

test('nobody objects: a stranger opens and triggers it, only the payee is paid, once', async () => {
  await fresh()
  await send(stranger, 'open', [proof, 0n])
  const c = await claim()
  assert.equal(c.state, 1)
  await refuses(send(stranger, 'open', [proof, 0n]), 'AlreadyOpened')
  await refuses(send(stranger, 'pay', [key]), 'TooEarly')
  await refuses(send(stranger, 'object', [key, 'no']), 'NotTreasurer')
  const free = (await balance(backstop)) - c.amount
  await refuses(send(treasurer, 'withdraw', [free + 1n]), 'NotFunded')
  await send(treasurer, 'withdraw', [free])
  await anvil.increaseTime({ seconds: DAY + 1 })
  await anvil.mine({ blocks: 1 })
  await refuses(send(treasurer, 'object', [key, 'too late']), 'NotWaiting')
  const had = await balance(payee)
  await send(stranger, 'pay', [key])
  assert.equal((await balance(payee)) - had, c.amount)
  assert.equal(c.amount, parseUnits('0.4', 6))
  await refuses(send(stranger, 'pay', [key]), 'NotWaiting')
  await refuses(send(stranger, 'open', [proof, 0n]), 'AlreadyOpened')
})

test('the treasurer objects in time: nothing is paid and the money is free again', async () => {
  await fresh()
  await send(stranger, 'open', [proof, 0n])
  const r = await send(treasurer, 'object', [key, 'kickback'])
  assert.equal(r.logs.length, 1)
  assert.equal((await claim()).state, 2)
  await refuses(send(treasurer, 'object', [key, 'again']), 'NotWaiting')
  assert.equal(await pub.readContract({ address: backstop, abi, functionName: 'reserved' }), 0n)
  await anvil.increaseTime({ seconds: DAY + 1 })
  await anvil.mine({ blocks: 1 })
  await refuses(send(stranger, 'pay', [key]), 'NotWaiting')
})

test('only the treasurer withdraws, from the backstop and from the pool', async () => {
  await fresh()
  await refuses(send(stranger, 'withdraw', [1n]), 'NotTreasurer')
  await refuses(pub.simulateContract({ address: pool, abi: contracts.pool.abi, functionName: 'withdraw', args: [0n], account: stranger }), 'NotTreasurer')
})

test('the memo must be exactly the tag, this chain, this pool and a real payee, then only zero bytes', async () => {
  const { memoHarness } = compileBackstop({ harness: true })
  const hash = await as(treasurer).deployContract({ ...memoHarness, args: [pool] })
  const { contractAddress: address } = await pub.waitForTransactionReceipt({ hash })
  const read = (text, size = 512) => {
    const memo = Buffer.alloc(size)
    memo.write(text)
    return pub.readContract({ address, abi: memoHarness.abi, functionName: 'payeeOf', args: [toHex(memo)] })
  }
  const to = payee.slice(2).toLowerCase()
  const good = `tearoff1:97:${pool.toLowerCase()}:0x${to}`
  assert.equal((await read(good)).toLowerCase(), payee.toLowerCase())
  assert.equal((await read(`tearoff1:97:${pool.toLowerCase()}:0x${to.toUpperCase()}`)).toLowerCase(), payee.toLowerCase())
  const bad = [
    good.replace('tearoff1', 'tearoff2'),
    good.replace(':97:', ':56:'), // the same memo written for another chain
    `${good.slice(0, -43)};0x${to}`,
    `${good.slice(0, -42)}1x${to}`,
    `${good.slice(0, -41)}X${to}`,
    `${good.slice(0, -1)}g`,
    `${good}0`, // one hex character too many
    `${good} thanks`,
    `tearoff1:97:${pool.toLowerCase()}:0x${'0'.repeat(40)}`,
  ]
  for (const text of bad) await refuses(read(text), 'BadMemo')
  await refuses(read(`${good}${'\0'.repeat(20)}x`), 'BadMemo') // hidden behind the padding
})

test('a claim the backstop cannot cover is not opened', async () => {
  await fresh()
  const [, , amount] = await check()
  await send(treasurer, 'withdraw', [(await balance(backstop)) - amount + 1n]) // one unit short
  await refuses(send(stranger, 'open', [proof, 0n]), 'NotFunded')
  assert.equal((await claim()).state, 0)
  assert.equal(await pub.readContract({ address: backstop, abi, functionName: 'reserved' }), 0n)
})

test('a payment the pool already reimbursed is never paid again', async () => {
  const slot = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [key, 0n]))
  const markPaid = () => anvil.setStorageAt({ address: pool, index: slot, value: toHex(1n, { size: 32 }) })
  await fresh()
  await markPaid()
  await refuses(send(stranger, 'open', [proof, 0n]), 'AlreadyClaimed')
  await check() // checking still works
  await fresh()
  await send(stranger, 'open', [proof, 0n])
  await markPaid()
  await anvil.increaseTime({ seconds: DAY + 1 })
  await anvil.mine({ blocks: 1 })
  const had = await balance(payee)
  await send(stranger, 'pay', [key])
  assert.equal(await balance(payee), had)
})

test('a backstop only takes a payment whose memo names its own pool, within that pool\'s cap', async () => {
  await fresh()
  const zero = `0x${'0'.repeat(40)}`
  const newPool = async (cap) => (await pub.waitForTransactionReceipt({
    hash: await as(treasurer).deployContract({ ...contracts.pool, args: [token, zero, `0x${'0'.repeat(64)}`, TOKENS_PER_ZEC, cap] }),
  })).contractAddress
  const backstopFor = async (poolAddress) =>
    (await deployBackstop({ rpc, account: treasurer, deployment: { pool: poolAddress, token }, receivers: [receiver], objectionPeriod: DAY })).address
  const amount = BigInt(payment.zatoshi) * TOKENS_PER_ZEC / 100_000_000n

  // Another pool: same code and merchant, but the payment's memo does not name it.
  backstop = await backstopFor(await newPool(MAX_PER_CLAIM))
  await refuses(check(), 'BadMemo')
  await refuses(send(stranger, 'open', [proof, 0n]), 'BadMemo')

  // The named pool, with a cap one unit under what was paid.
  await fresh()
  await anvil.setCode({ address: pool, bytecode: await pub.getCode({ address: await newPool(amount - 1n) }) })
  backstop = await backstopFor(pool)
  await refuses(send(stranger, 'open', [proof, 0n]), 'BadAmount')
  await fresh()
})

test('the committed Sinsemilla points are the ones the protocol defines', () => {
  const table = readFileSync(join(ROOT, 'contracts/sinsemilla-s.bin')).toString('hex')
  for (const i of [0, 1, 255, 256, 379, 380, 1023]) {
    const { x, y } = sinsemillaS(i)
    assert.equal(table.slice(i * 128, i * 128 + 128), toHex(x, { size: 32 }).slice(2) + toHex(y, { size: 32 }).slice(2))
  }
})
