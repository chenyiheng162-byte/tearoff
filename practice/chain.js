// A private copy of BSC testnet inside this browser tab: a JavaScript EVM (ethereumjs) that runs the pool and backstop
// from contracts/ and reads everything else (the BNB Attestation Service) from a public RPC when it needs it.
// It answers the JSON-RPC calls the page makes. Nothing is sent to a public chain; closing the tab forgets it.
import { createCustomCommon, Hardfork, Mainnet } from '@ethereumjs/common'
import { createEVM } from '@ethereumjs/evm'
import { SimpleStateManager } from '@ethereumjs/statemanager'
import { Account, Address, bytesToHex, createAddressFromString, hexToBytes } from '@ethereumjs/util'
import { concat, keccak256, numberToHex, toHex } from 'viem'

const GAS = 60_000_000n
const ZERO = `0x${'0'.repeat(40)}`
const ZERO32 = `0x${'0'.repeat(64)}`
const word = (hex) => `0x${hex.slice(2).padStart(64, '0')}`

/** State that starts as the public chain: whatever this tab has not written is read from `rpc` once. */
class ForkState extends SimpleStateManager {
  constructor(rpc) {
    super()
    this.rpc = rpc
    this.remote = new Map()
    this.wiped = new Set() // contracts created here: their storage starts empty, whatever the public chain has there
  }

  once(key, load) {
    if (!this.remote.has(key)) {
      const value = load()
      this.remote.set(key, value)
      value.catch(() => this.remote.delete(key)) // a failed read may be tried again
    }
    return this.remote.get(key)
  }

  remoteCode(address) { return this.once(`code ${address}`, async () => (await this.rpc('eth_getCode', [address, 'latest'])) ?? '0x') }

  async getAccount(address) {
    const key = address.toString()
    if (this.topAccountStack().has(key)) return super.getAccount(address)
    const code = await this.remoteCode(key)
    return code === '0x' ? new Account() : new Account(1n, 0n, undefined, hexToBytes(keccak256(code)))
  }

  async getCode(address) {
    const key = address.toString()
    return this.topCodeStack().has(key) ? super.getCode(address) : hexToBytes(await this.remoteCode(key))
  }

  async getCodeSize(address) { return (await this.getCode(address)).length }

  async getStorage(address, slot) {
    const at = address.toString()
    const key = bytesToHex(slot)
    if (this.wiped.has(at) || this.topStorageStack().has(`${at}_${key}`)) return super.getStorage(address, slot)
    return hexToBytes(await this.once(`slot ${at} ${key}`, async () => word(await this.rpc('eth_getStorageAt', [at, key, 'latest']))))
  }

  async clearStorage(address) {
    this.wiped.add(address.toString())
    return super.clearStorage(address)
  }
}

const blockHash = (n) => keccak256(toHex(`practice block ${n}`))

export class PracticeChain {
  static async open(rpc) {
    const chain = new PracticeChain()
    const common = createCustomCommon({ chainId: 97, name: 'bsc-testnet-practice' }, Mainnet, { hardfork: Hardfork.Prague })
    chain.state = new ForkState(rpc)
    chain.evm = await createEVM({ common, stateManager: chain.state })
    chain.head = Number(BigInt(await rpc('eth_blockNumber', [])))
    chain.first = chain.head
    chain.skipped = 0 // seconds added by "skip the waiting time"
    chain.time = 0
    chain.times = new Map()
    chain.txs = new Map()
    chain.receipts = new Map()
    chain.queue = Promise.resolve()
    chain.stamp()
    return chain
  }

  now() { return Math.max(this.time, Math.floor(Date.now() / 1000) + this.skipped) }
  stamp() { this.time = this.now(); this.times.set(this.head, this.time) }

  /** The EVM is one machine: calls that arrive together run one after the other. */
  alone(job) {
    const run = this.queue.then(job, job)
    this.queue = run.catch(() => {})
    return run
  }

  async execute(m, number, timestamp) {
    const caller = createAddressFromString(m.from ?? ZERO)
    const res = await this.evm.runCall({
      caller, origin: caller, to: m.to ? createAddressFromString(m.to) : undefined, data: hexToBytes(m.data ?? m.input ?? '0x'),
      value: BigInt(m.value ?? 0), gasLimit: GAS, gasPrice: 0n,
      block: { header: { number: BigInt(number), timestamp: BigInt(timestamp), coinbase: new Address(new Uint8Array(20)), difficulty: 0n,
        prevRandao: new Uint8Array(32), gasLimit: GAS, baseFeePerGas: 0n, getBlobGasPrice: () => 1n } },
    })
    await this.evm.journal.cleanup()
    this.evm.transientStorage.clear()
    return res
  }

  /** Runs a call and keeps nothing. A revert is thrown the way a node reports it. */
  simulate(m) {
    return this.alone(async () => {
      await this.evm.journal.checkpoint()
      try {
        const { execResult: r } = await this.execute(m, this.head, this.now())
        if (r.exceptionError) throw Object.assign(new Error(`execution reverted: ${r.exceptionError.error}`), { code: 3, data: bytesToHex(r.returnValue) })
        return r
      } finally {
        await this.evm.journal.revert()
      }
    })
  }

  /** Mines one transaction in its own block. There are no keys here: `from` is taken as given. */
  send(m) {
    return this.alone(async () => {
      const number = this.head + 1
      const input = m.data ?? m.input ?? '0x'
      const from = m.from.toLowerCase()
      const { execResult: r, createdAddress } = await this.execute(m, number, this.now())
      this.head = number
      this.stamp()
      const hash = keccak256(concat([from, toHex(number), input]))
      const place = { blockHash: blockHash(number), blockNumber: toHex(number), transactionIndex: '0x0', transactionHash: hash }
      const logs = r.exceptionError ? [] : (r.logs ?? []).map(([address, topics, data], i) => ({
        ...place, address: bytesToHex(address), topics: topics.map((t) => bytesToHex(t)), data: bytesToHex(data), logIndex: toHex(i), removed: false }))
      const gas = toHex(r.executionGasUsed)
      this.txs.set(hash, { ...place, hash, from, to: m.to ?? null, input, value: '0x0', nonce: '0x0', gas, gasPrice: '0x0', type: '0x0', chainId: '0x61', v: '0x0', r: ZERO32, s: ZERO32 })
      this.receipts.set(hash, { ...place, from, to: m.to ?? null, status: r.exceptionError ? '0x0' : '0x1', contractAddress: createdAddress?.toString() ?? null,
        gasUsed: gas, cumulativeGasUsed: gas, effectiveGasPrice: '0x0', logsBloom: `0x${'0'.repeat(512)}`, type: '0x0', logs })
      return hash
    })
  }

  block(n) {
    if (n > this.head || n < this.first) return null
    return { number: toHex(n), hash: blockHash(n), parentHash: blockHash(n - 1), timestamp: toHex(this.times.get(n)), transactions: [], baseFeePerGas: '0x0',
      gasLimit: toHex(GAS), gasUsed: '0x0', difficulty: '0x0', totalDifficulty: '0x0', size: '0x0', nonce: '0x0000000000000000', extraData: '0x', logsBloom: `0x${'0'.repeat(512)}`,
      miner: ZERO, mixHash: ZERO32, sha3Uncles: ZERO32, stateRoot: ZERO32, receiptsRoot: ZERO32, transactionsRoot: ZERO32, uncles: [] }
  }

  account(address, change) {
    return this.alone(async () => {
      const at = createAddressFromString(address)
      const account = await this.state.getAccount(at)
      if (!change) return account
      await change(account, at)
      await this.state.putAccount(at, account)
      return null
    })
  }

  /** A contract address that exists on the public chain, made empty here so the same contract can be created again. */
  empty(address) {
    return this.alone(async () => {
      const at = createAddressFromString(address)
      await this.state.putCode(at, new Uint8Array())
      await this.state.putAccount(at, new Account())
      await this.state.clearStorage(at)
    })
  }

  /** EIP-1193, for viem's custom() transport. */
  async request({ method, params = [] }) {
    const [p, q] = params
    switch (method) {
      case 'eth_chainId': return '0x61'
      case 'eth_blockNumber': return toHex(this.head)
      case 'eth_gasPrice': case 'eth_maxPriorityFeePerGas': return '0x0'
      case 'eth_getBalance': return toHex((await this.account(p)).balance)
      case 'eth_getTransactionCount': return toHex((await this.account(p)).nonce)
      case 'eth_getCode': return this.alone(async () => bytesToHex(await this.state.getCode(createAddressFromString(p))))
      case 'eth_getStorageAt': return this.alone(async () => bytesToHex(await this.state.getStorage(createAddressFromString(p), hexToBytes(numberToHex(BigInt(q), { size: 32 })))))
      case 'eth_call': return bytesToHex((await this.simulate(p)).returnValue)
      case 'eth_estimateGas': return toHex((await this.simulate(p)).executionGasUsed)
      case 'eth_getBlockByNumber': return this.block(typeof p === 'string' && p.startsWith('0x') ? Number(p) : this.head)
      case 'eth_getTransactionByHash': return this.txs.get(p) ?? null
      case 'eth_getTransactionReceipt': return this.receipts.get(p) ?? null
      case 'eth_sendTransaction': return this.send(p)
      // The page talks to this chain as it does to the local fork, so the same few test calls work here.
      case 'anvil_impersonateAccount': return null
      case 'anvil_setBalance': return this.account(p, (a) => { a.balance = BigInt(q) })
      case 'anvil_setNonce': return this.account(p, (a) => { a.nonce = BigInt(q) })
      case 'evm_increaseTime': this.skipped += Number(p); return toHex(Number(p))
      case 'anvil_mine': this.head++; this.stamp(); return null
      default: throw Object.assign(new Error(`the practice chain does not answer ${method}`), { code: -32601 })
    }
  }
}
