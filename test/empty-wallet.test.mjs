// A visitor who has never used BSC testnet: wallet knows only Ethereum mainnet, holds nothing.
// Offline. The same wallet is used against the page by test/empty-wallet-page.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createWalletClient, custom, defineChain } from 'viem'
import { connect, ensureChain, requireGas, FAUCET } from '../web/wallet.js'
import { emptyWallet } from './empty-wallet.mjs'

const bsc = defineChain({
  id: 97, name: 'BSC testnet', nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: { default: { http: ['https://bsc-testnet-rpc.publicnode.com'] } },
  blockExplorers: { default: { name: 'BscScan testnet', url: 'https://testnet.bscscan.com' } },
})
const ADDR = '0x1111111111111111111111111111111111111111'

test('the old call, on a wallet without BSC testnet, is the error a visitor saw', async () => {
  const { eth } = emptyWallet({ install: false })
  const wallet = createWalletClient({ chain: bsc, transport: custom(eth), account: ADDR })
  await assert.rejects(() => wallet.switchChain({ id: 97 }), /Unrecognized chain ID/)
})

test('a wallet without BSC testnet is asked to add it, then switched', async () => {
  const { eth, log } = emptyWallet({ install: false })
  const wallet = await connect(eth, bsc)
  assert.equal(await wallet.getChainId(), 97)
  assert.deepEqual(log.filter((m) => m.startsWith('wallet_')), ['wallet_switchEthereumChain', 'wallet_addEthereumChain', 'wallet_switchEthereumChain'])
})

test('a wallet that already has the chain is not asked to add it', async () => {
  const { eth, log } = emptyWallet({ install: false, chains: ['0x1', '0x61'], chain: '0x1' })
  await connect(eth, bsc)
  assert.equal(log.includes('wallet_addEthereumChain'), false)
})

test('a wallet that adds the chain and switches by itself is switched once more without an error', async () => {
  const { eth, setChain } = emptyWallet({ install: false })
  const real = eth.request
  eth.request = async (a) => { const r = await real(a); if (a.method === 'wallet_addEthereumChain') setChain('0x61'); return r }
  assert.equal(await (await connect(eth, bsc)).getChainId(), 97)
})

test('declining to add the chain says so in plain words and sends nothing', async () => {
  const { eth, log } = emptyWallet({ install: false, reject: ['wallet_addEthereumChain'] })
  await assert.rejects(() => connect(eth, bsc), (e) => /BSC testnet was not added to the wallet.*press the button again/.test(e.message) && !/Unrecognized/.test(e.message))
  assert.equal(log.includes('eth_sendTransaction'), false)
})

test('declining to switch a chain the wallet has says so in plain words', async () => {
  const { eth } = emptyWallet({ install: false, chains: ['0x1', '0x61'], reject: ['wallet_switchEthereumChain'] })
  await assert.rejects(() => connect(eth, bsc), /was not switched to BSC testnet/)
})

test('declining the connection, and a wallet with no account, are explained', async () => {
  await assert.rejects(() => connect(emptyWallet({ install: false, reject: ['eth_requestAccounts'] }).eth, bsc), /connection was declined/)
  await assert.rejects(() => connect(emptyWallet({ install: false, accounts: [] }).eth, bsc), /no account to use/)
})

test('an account that may not act is refused before it is asked to add or switch a chain', async () => {
  const { eth, log } = emptyWallet({ install: false })
  await assert.rejects(() => connect(eth, bsc, () => { throw new Error('Only the pool treasurer can reimburse') }), /Only the pool treasurer/)
  assert.deepEqual(log.filter((m) => m.startsWith('wallet_')), [])
})

test('a wallet that reports another chain after the switch is caught', async () => {
  const { eth } = emptyWallet({ install: false, chains: ['0x1', '0x61'] })
  const real = eth.request
  eth.request = async (a) => (a.method === 'wallet_switchEthereumChain' ? null : real(a)) // says yes, stays on mainnet
  await assert.rejects(() => connect(eth, bsc), /not on BSC testnet/)
})

test('a visitor who switches chain after connecting is told, not charged', async () => {
  const w = emptyWallet({ install: false })
  const wallet = await connect(w.eth, bsc)
  w.setChain('0x1')
  await assert.rejects(() => wallet.sendTransaction({ to: ADDR, value: 0n }), /does not match the target chain/)
  assert.equal(w.log.includes('SIGN-WINDOW'), false)
})

const pub = (balance, { gas = 90000n, price = 100000000n } = {}) => ({ getBalance: async () => balance, getGasPrice: async () => price, gas })

test('no coins: refused before any signature window, with the faucet', async () => {
  const w = emptyWallet({ install: false })
  const p = pub(0n)
  await assert.rejects(() => requireGas(p, ADDR, async () => p.gas),
    (e) => e.message.includes('holds 0 tBNB') && e.message.includes('nothing was signed') && e.message.includes(FAUCET))
  assert.equal(w.log.includes('SIGN-WINDOW'), false)
})

test('enough coins passes; a failed balance lookup does not block a good account', async () => {
  const p = pub(10n ** 17n)
  await requireGas(p, ADDR, async () => p.gas)
  await requireGas({ getBalance: async () => { throw new Error('timeout') }, getGasPrice: async () => 1n }, ADDR, async () => 1n)
})

test('the page asks for gas and for the chain only through these helpers', () => {
  const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8')
  assert.equal(/\.switchChain\(/.test(app), false, 'app.js must use connect() from wallet.js')
  const sends = app.match(/\.writeContract\(/g)?.length ?? 0
  const checks = app.match(/requireGas\(/g)?.length ?? 0
  assert.ok(sends > 0 && checks >= sends, `${sends} writeContract call(s), ${checks} gas check(s)`)
})

test('step 3 explains who triggers a payout and what happens if the pool already paid', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
  const instructions = html.match(/<section id="backstop"[^>]*>[\s\S]*?<p>([\s\S]*?)<\/p>/)?.[1] ?? ''
  assert.match(instructions, /anyone can trigger the payout/i)
  assert.match(instructions, /pool already reimbursed.*no second payment/i)
})
