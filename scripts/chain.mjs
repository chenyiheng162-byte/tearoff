// Shared chain helpers: compile with solc-js, start a local anvil fork, deploy.
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import solc from 'solc'
import {
  createPublicClient, createWalletClient, createTestClient, http, keccak256, encodePacked,
  parseAbi, parseUnits, defineChain, getContractAddress,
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

export function compile() {
  const input = {
    language: 'Solidity',
    sources: { 'TearoffPool.sol': { content: readFileSync(join(ROOT, 'contracts/TearoffPool.sol'), 'utf8') } },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'cancun',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
    },
  }
  const out = JSON.parse(solc.compile(JSON.stringify(input)))
  const errors = (out.errors || []).filter((e) => e.severity === 'error')
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join('\n'))
  const pick = (n) => {
    const c = out.contracts['TearoffPool.sol'][n]
    return { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` }
  }
  return { pool: pick('TearoffPool'), token: pick('DemoUSD') }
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
