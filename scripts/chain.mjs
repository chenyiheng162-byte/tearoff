// Shared chain helpers: compile with solc-js, start a local anvil fork, deploy.
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import solc from 'solc'
import {
  createPublicClient, createWalletClient, createTestClient, http, keccak256, encodePacked,
  parseAbi, parseUnits, defineChain, getContractAddress, encodeAbiParameters, toHex,
} from 'viem'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const TESTNET_RPC = process.env.BSC_TESTNET_RPC || 'https://bsc-testnet-rpc.publicnode.com'
// BNB Attestation Service on BSC testnet, as listed in the official bas-contract README.
export const BAS = '0x6c2270298b1e6046898a322acB3Cbad6F99f7CBD'
export const SCHEMA = 'bytes32 claimKey,address payee,uint256 amount,bytes32 commitment'
export const TOKENS_PER_ZEC = parseUnits('40', 6) // fixed demo rate, not a market price
export const MAX_PER_CLAIM = parseUnits('100', 6)

const basAbi = parseAbi(['function getSchemaRegistry() view returns (address)'])
const registryAbi = parseAbi([
  'function register(string schema,address resolver,bool revocable) returns (bytes32)',
  'function getSchema(bytes32 uid) view returns ((bytes32 uid,address resolver,bool revocable,string schema))',
])

const SOURCES = ['TearoffPool.sol', 'ShieldedPaymentVerifier.sol', 'TearoffBackstop.sol']

// solc-js takes seconds to a minute, and the page tests start the demo several times: compile each set once per process.
const built = new Map()
function build(files, settings) {
  const id = JSON.stringify([files, settings])
  if (!built.has(id)) built.set(id, compileFiles(files, settings))
  return built.get(id)
}

function compileFiles(files, settings) {
  const input = {
    language: 'Solidity',
    sources: Object.fromEntries(files.map((f) => [basename(f), { content: readFileSync(join(ROOT, 'contracts', f), 'utf8') }])),
    settings: { evmVersion: 'cancun', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } }, ...settings },
  }
  const out = JSON.parse(solc.compile(JSON.stringify(input)))
  const errors = (out.errors || []).filter((e) => e.severity === 'error')
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join('\n'))
  return (file, name) => {
    const c = out.contracts[file][name]
    return { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` }
  }
}

export function compile() {
  const pick = build(SOURCES.slice(0, 1), { optimizer: { enabled: true, runs: 200 } })
  return { pool: pick('TearoffPool.sol', 'TearoffPool'), token: pick('TearoffPool.sol', 'DemoUSD') }
}

/** The on-chain Zcash check. Built apart from the pool, whose published bytecode must not change. */
export function compileBackstop({ harness = false } = {}) {
  const pick = build([...SOURCES.slice(1), ...(harness ? ['../test/CommitmentHarness.sol'] : [])], { optimizer: { enabled: true, runs: 200 }, viaIR: true })
  return { ...(harness && { harness: pick('CommitmentHarness.sol', 'CommitmentHarness'), memoHarness: pick('CommitmentHarness.sol', 'MemoHarness') }), verifier: pick('ShieldedPaymentVerifier.sol', 'ShieldedPaymentVerifier'), backstop: pick('TearoffBackstop.sol', 'TearoffBackstop') }
}

/** A throwaway testnet deployer, kept outside the repository. The key is never printed. */
export function deployer() {
  const file = process.env.TEAROFF_KEY_FILE || join(homedir(), '.config/bnb-tracks-1224/tearoff/deployer.key')
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, generatePrivateKey(), { mode: 0o600 })
  }
  chmodSync(file, 0o600)
  return privateKeyToAccount(readFileSync(file, 'utf8').trim())
}

export const chainFor = (rpc) =>
  defineChain({
    id: 97,
    name: 'BSC testnet',
    nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  })

/** Starts `anvil` as a fork of BSC testnet. Only the process started here is ever stopped. */
export async function startFork(port = 8545) {
  // Another node already on this port would answer in anvil's place, and the demo would talk to the wrong chain.
  await new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', () => reject(new Error(`port ${port} is in use; stop what runs there and try again`)))
    probe.listen(port, '127.0.0.1', () => probe.close(resolve))
  })
  // Not node_modules/.bin/anvil: on Linux npm drops that link, because two packages claim the same name.
  const bin = join(ROOT, 'node_modules/@foundry-rs/anvil/bin.mjs')
  const child = spawn(process.execPath, [bin, '--fork-url', TESTNET_RPC, '--port', String(port), '--chain-id', '97', '--silent'], {
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  const rpc = `http://127.0.0.1:${port}`
  const client = createPublicClient({ chain: chainFor(rpc), transport: http(rpc) })
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error('anvil exited early')
    try {
      await client.getBlockNumber()
      return { rpc, stop: () => child.kill('SIGTERM') }
    } catch {
      await new Promise((r) => setTimeout(r, 500))
    }
  }
  child.kill('SIGTERM')
  throw new Error('anvil did not start')
}

/**
 * Deploys token + pool, registers the BAS schema if needed and funds the pool. Safe to run again:
 * the token is always the deployer's nonce 0 and the pool its nonce 1, and a step that is already
 * on chain is skipped. So a run that stops half way keeps the pool address the Zcash memo names.
 */
export async function deploy({ rpc, account, local = false }) {
  const chain = chainFor(rpc)
  const pub = createPublicClient({ chain, transport: http(rpc) })
  const wallet = createWalletClient({ chain, transport: http(rpc), account })
  const treasurer = typeof account === 'string' ? account : account.address
  const tokenAddress = getContractAddress({ from: treasurer, nonce: 0n })
  const poolAddress = getContractAddress({ from: treasurer, nonce: 1n })
  if (local) {
    const test = createTestClient({ chain, mode: 'anvil', transport: http(rpc) })
    await test.setBalance({ address: treasurer, value: parseUnits('1', 18) })
    if (typeof account === 'string') {
      // Demo without the key: act as the published treasurer at nonce 0, so the pool gets the
      // address that the real Zcash payment names in its memo.
      await test.impersonateAccount({ address: account })
      for (const at of [tokenAddress, poolAddress]) {
        await test.setCode({ address: at, bytecode: '0x' })
        await test.setNonce({ address: at, nonce: 0 })
      }
      await test.setNonce({ address: account, nonce: 0 })
    }
  }
  const { pool, token } = compile()
  const txs = {}
  const wait = async (label, hash) => {
    const r = await pub.waitForTransactionReceipt({ hash })
    if (r.status !== 'success') throw new Error(`${label} reverted`)
    txs[label] = hash
    return r
  }
  const send = async (label, address, abi, functionName, args) =>
    wait(label, await wallet.writeContract({ address, abi, functionName, args }))
  const exists = async (address) => ((await pub.getCode({ address })) ?? '0x') !== '0x'

  const zero = '0x0000000000000000000000000000000000000000'
  const uid = keccak256(encodePacked(['string', 'address', 'bool'], [SCHEMA, zero, false]))
  const ensure = async (label, nonce, address, request) => {
    if (await exists(address)) return
    const next = await pub.getTransactionCount({ address: treasurer })
    if (next !== nonce) {
      throw new Error(`${label}: deployer nonce is ${next}, expected ${nonce}; the address in the Zcash memo can no longer be produced`)
    }
    await wait(label, await wallet.deployContract(request))
  }
  await ensure('deployToken', 0, tokenAddress, { abi: token.abi, bytecode: token.bytecode })
  await ensure('deployPool', 1, poolAddress, {
    abi: pool.abi, bytecode: pool.bytecode,
    args: [tokenAddress, BAS, uid, TOKENS_PER_ZEC, MAX_PER_CLAIM],
  })
  const registry = await pub.readContract({ address: BAS, abi: basAbi, functionName: 'getSchemaRegistry' })
  const existing = await pub.readContract({ address: registry, abi: registryAbi, functionName: 'getSchema', args: [uid] })
  if (existing.uid !== uid) await send('registerSchema', registry, registryAbi, 'register', [SCHEMA, zero, false])
  const funds = await pub.readContract({ address: tokenAddress, abi: token.abi, functionName: 'balanceOf', args: [poolAddress] })
  const paid = await pub.readContract({ address: poolAddress, abi: pool.abi, functionName: 'recordCount' })
  if (funds === 0n && paid === 0n) await send('fundPool', tokenAddress, token.abi, 'mint', [poolAddress, parseUnits('500', 6)])
  return {
    chainId: 97, pool: poolAddress, token: tokenAddress, bas: BAS, schema: uid,
    tokensPerZec: String(TOKENS_PER_ZEC), maxPerClaim: String(MAX_PER_CLAIM), treasurer, txs,
  }
}

/** Three contracts that only hold the Sinsemilla points: a STOP byte, then the data. */
export function tableParts() {
  const table = readFileSync(join(ROOT, 'contracts/sinsemilla-s.bin'))
  return [0, 1, 2].map((i) => {
    const data = table.subarray(i * 380 * 64, (i + 1) * 380 * 64)
    const size = (data.length + 1).toString(16).padStart(4, '0')
    return `0x61${size}80600a3d393df300${data.toString('hex')}`
  })
}

/** Easiest block Zcash testnet allows. On mainnet a treasurer would set a target near the current one. */
export const TESTNET_MAX_TARGET = (1n << 251n) - 1n

/**
 * Deploys the verifier and the backstop for an existing pool, and funds the backstop with demo tokens.
 * `done` holds what an earlier, interrupted run already deployed; `save` is called after every step.
 */
export async function deployBackstop({ rpc, account, deployment, receivers, objectionPeriod, maxTarget = TESTNET_MAX_TARGET, fund = parseUnits('200', 6), done = {}, save = () => {} }) {
  const chain = chainFor(rpc)
  const pub = createPublicClient({ chain, transport: http(rpc) })
  const wallet = createWalletClient({ chain, transport: http(rpc), account })
  const { verifier, backstop } = compileBackstop()
  const { token } = compile()
  const d = { txs: {}, ...done }
  const step = async (label, send) => {
    if (d.txs[label]) return pub.waitForTransactionReceipt({ hash: d.txs[label] })
    d.txs[label] = await send()
    save(d)
    const r = await pub.waitForTransactionReceipt({ hash: d.txs[label] })
    if (r.status !== 'success') {
      delete d.txs[label]
      save(d)
      throw new Error(`${label} reverted`)
    }
    return r
  }
  const parts = []
  for (const [i, data] of tableParts().entries()) parts.push((await step(`table${i}`, () => wallet.sendTransaction({ data }))).contractAddress)
  d.verifier = (await step('verifier', () => wallet.deployContract({ ...verifier, args: parts }))).contractAddress
  d.address = (await step('backstop', () => wallet.deployContract({
    ...backstop, args: [d.verifier, deployment.pool, maxTarget, BigInt(objectionPeriod), receivers],
  }))).contractAddress
  d.objectionPeriod = Number(objectionPeriod)
  await step('fund', () => wallet.writeContract({ address: deployment.token, abi: token.abi, functionName: 'mint', args: [d.address, fund] }))
  save(d)
  return d
}

/**
 * The same contracts for a pool that has no backstop yet, as an eth_call state override: a node runs their
 * bytecode for one read-only call and forgets it. Nothing is deployed, so no claim can be opened this way.
 */
export async function lentBackstop({ pub, deployment, receivers, maxTarget = TESTNET_MAX_TARGET, objectionPeriod = 600n }) {
  // Constructors run inside eth_call too: each one returns the code it would have deployed.
  const [a, b, c, verifierAt, address] = [0xa001, 0xa002, 0xa003, 0xa004, 0xa005].map((n) => toHex(n, { size: 20 }))
  const { verifier, backstop } = compileBackstop()
  const stateOverride = []
  const lend = async (at, data, stateDiff) => {
    const { data: code } = await pub.call({ data, stateOverride, gas: 45_000_000n })
    stateOverride.push({ address: at, code, ...(stateDiff && { stateDiff }) })
  }
  for (const [i, data] of tableParts().entries()) await lend([a, b, c][i], data)
  await lend(verifierAt, verifier.bytecode + [a, b, c].map((x) => encodeAbiParameters([{ type: 'address' }], [x]).slice(2)).join(''))
  // The merchant list is storage (slot 0), which a constructor in eth_call cannot leave behind: written by hand.
  const slot = (n) => toHex(n, { size: 32 })
  const base = BigInt(keccak256(slot(0n)))
  const fields = receivers.flatMap((m) => [BigInt(m.d), m.pkX, m.pkY, m.gX, m.gY])
  const { inputs } = backstop.abi.find((x) => x.type === 'constructor')
  await lend(address, backstop.bytecode + encodeAbiParameters(inputs, [verifierAt, deployment.pool, maxTarget, objectionPeriod, receivers]).slice(2),
    [{ slot: slot(0n), value: slot(BigInt(receivers.length)) }, ...fields.map((v, i) => ({ slot: slot(base + BigInt(i)), value: slot(v) }))])
  return { address, stateOverride }
}
