import {
  createPublicClient, createWalletClient, createTestClient, custom, http, defineChain,
  formatUnits, parseAbi, BaseError,
} from 'viem'
import { getNoirWallet } from '@noir-wallet/sdk'
import { loadCore } from './core.js'
import { getTransaction, latestHeight, hexToBytes } from './lightwalletd.js'
import { checks, claimKey, decodeReceipt, encodeReceipt, memoFor } from './protocol.js'
import { keccak256 } from 'viem'

const poolAbi = parseAbi([
  'function reimburse(bytes32 claimKey,address payee,uint64 zatoshi,bytes32 merchant) returns (bytes32)',
  'function quote(uint64) view returns (uint256)',
  'function maxPerClaim() view returns (uint256)',
  'function claimed(bytes32) view returns (bytes32)',
  'function merchantAllowed(bytes32) view returns (bool)',
  'function treasurer() view returns (address)',
  'error NotTreasurer()', 'error MerchantNotAllowed()', 'error AlreadyClaimed()', 'error BadAmount()', 'error TransferFailed()',
])
const tokenAbi = parseAbi(['function balanceOf(address) view returns (uint256)'])

const $ = (id) => document.getElementById(id)
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props)
  n.append(...kids)
  return n
}
const zec = (zatoshi) => formatUnits(BigInt(zatoshi), 8)
const short = (s) => `${s.slice(0, 10)}…${s.slice(-8)}`
const errorText = (e) => (e instanceof BaseError ? e.shortMessage + (e.walk((x) => x.data?.errorName)?.data?.errorName ? ` (${e.walk((x) => x.data?.errorName).data.errorName})` : '') : e.message)

let config, deployment, core

async function json(url) {
  const res = await fetch(url, { cache: 'no-store' })
  return res.ok ? res.json() : null
}

function chain() {
  return defineChain({
    id: 97, name: 'BSC testnet',
    nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
    rpcUrls: { default: { http: [deployment.rpc || config.rpc] } },
  })
}
const publicClient = () => createPublicClient({ chain: chain(), transport: http() })

async function transaction(txid) {
  const [tx, tip] = await Promise.all([getTransaction(config.lightwalletd, txid), latestHeight(config.lightwalletd)])
  return { ...tx, tip }
}

// ---------- 1. payer ----------

function memoPreview() {
  const payee = $('payee').value.trim()
  $('memo').textContent = /^0x[0-9a-fA-F]{40}$/.test(payee) && deployment
    ? memoFor(deployment.pool, payee) : 'enter your BNB Chain address'
}

async function payWithNoir() {
  const out = $('noirStatus')
  try {
    const wallet = getNoirWallet()
    if (!wallet) throw new Error('Noir Wallet is not installed in this browser. Use any wallet that can send a shielded memo.')
    const memo = $('memo').textContent
    if (!memo.startsWith('tearoff1:')) throw new Error('Enter your BNB Chain address first.')
    await wallet.zcash.connect()
    const txid = await wallet.zcash.sendTransaction({
      to: config.merchants[0].address, amount: $('amount').value, memo, fundingSource: 'shielded',
    })
    $('txid').value = txid
    out.textContent = `Broadcast ${txid}`
  } catch (e) {
    out.textContent = errorText(e)
  }
}

async function tearOff() {
  const box = $('receipts')
  box.replaceChildren(el('p', { textContent: 'Fetching the transaction…' }))
  try {
    const txid = $('txid').value.trim().toLowerCase()
    const { raw } = await transaction(txid)
    const { outputs } = core({ op: 'disclose', tx: raw, ufvk: $('ufvk').value })
    const payments = outputs.filter((o) => !o.change)
    if (!payments.length) throw new Error('This viewing key did not send a payment in that transaction.')
    box.replaceChildren(...payments.map((o) => {
      const receipt = encodeReceipt({ txid, ...o })
      const link = `${location.href.split('#')[0]}#r=${receipt}`
      return el('div', { className: 'stub' },
        el('strong', { textContent: `${zec(o.zatoshi)} TAZ` }),
        el('div', { textContent: `memo: ${o.memo || '(none)'}` }),
        el('textarea', { readOnly: true, rows: 3, value: receipt, id: 'receiptOut' }),
        el('button', { textContent: 'Copy link', onclick: () => navigator.clipboard.writeText(link) }),
        el('button', { textContent: 'Hand it to the treasurer', onclick: () => { $('receipt').value = receipt; openReceipt() } }),
      )
    }))
  } catch (e) {
    box.replaceChildren(el('p', { className: 'bad', textContent: errorText(e) }))
  }
  // The viewing key is not kept once the receipt exists.
  $('ufvk').value = ''
}

// ---------- 2. treasurer ----------

let current

async function claimSecret(signer) {
  if (signer.kind === 'wallet') {
    const signature = await signer.wallet.signMessage({ message: `Tearoff claim-key secret\npool ${deployment.pool}\nchain 97` })
    return new Uint8Array(await crypto.subtle.digest('SHA-256', hexToBytes(signature.slice(2))))
  }
  // Local fork only: the node holds no signing key for us, so keep a random secret in this browser.
  const name = `tearoff-secret-${deployment.pool}-${deployment.deployBlock}`
  if (!localStorage.getItem(name)) {
    localStorage.setItem(name, Array.from(crypto.getRandomValues(new Uint8Array(32)), (x) => x.toString(16).padStart(2, '0')).join(''))
  }
  return hexToBytes(localStorage.getItem(name))
}

async function treasurerSigner() {
  if (deployment.local) {
    const test = createTestClient({ chain: chain(), mode: 'anvil', transport: http() })
    await test.impersonateAccount({ address: deployment.treasurer })
    return { kind: 'fork', wallet: createWalletClient({ chain: chain(), transport: http(), account: deployment.treasurer }) }
  }
  if (!window.ethereum) throw new Error('Connect the treasurer wallet (BSC testnet) to reimburse.')
  const [account] = await window.ethereum.request({ method: 'eth_requestAccounts' })
  const wallet = createWalletClient({ chain: chain(), transport: custom(window.ethereum), account })
  await wallet.switchChain({ id: 97 })
  return { kind: 'wallet', wallet }
}

async function openReceipt() {
  const list = $('checks')
  current = undefined
  $('pay').disabled = true
  $('payResult').replaceChildren()
  $('seen').hidden = true
  list.replaceChildren(el('li', { textContent: 'Fetching the transaction…' }))
  try {
    const receipt = decodeReceipt($('receipt').value)
    const tx = await transaction(receipt.txid)
    const opened = core({ op: 'open', tx: tx.raw, pool: receipt.pool, index: receipt.index, ock: receipt.ock })
    if (!deployment) throw new Error('The output opened, but no pool deployment is configured.')
    const result = checks({ receipt, opened, height: tx.height, tip: tx.tip, deployment, merchants: config.merchants, minConfirmations: config.minConfirmations })

    let quote
    const rows = [...result.rows]
    try {
      const pub = publicClient()
      const read = (functionName, args = []) => pub.readContract({ address: deployment.pool, abi: poolAbi, functionName, args })
      const [q, cap, listed] = await Promise.all([
        read('quote', [BigInt(opened.zatoshi)]), read('maxPerClaim'),
        read('merchantAllowed', [keccak256(`0x${opened.receiver}`)]),
      ])
      quote = q
      rows.push({ ok: listed && q > 0n && q <= cap, label: 'Within the pool rules on BNB Chain', detail: `${formatUnits(q, 6)} tUSD, cap ${formatUnits(cap, 6)}` })
    } catch (e) {
      rows.push({ ok: false, label: 'Within the pool rules on BNB Chain', detail: `pool not reachable: ${errorText(e)}` })
    }

    list.replaceChildren(...rows.map((r) =>
      el('li', { className: r.ok ? 'ok' : 'bad' }, el('b', { textContent: r.label }), el('span', { textContent: r.detail }))))
    $('seenAmount').textContent = `${zec(opened.zatoshi)} TAZ`
    $('seenTo').textContent = result.merchant?.label ?? short(opened.address)
    $('seenMemo').textContent = opened.memo || '(none)'
    $('seen').hidden = false
    current = { receipt, opened, result, quote }
    $('pay').disabled = !rows.every((r) => r.ok)
    $('pay').textContent = quote !== undefined ? `Reimburse ${formatUnits(quote, 6)} tUSD` : 'Reimburse'
  } catch (e) {
    list.replaceChildren(el('li', { className: 'bad' }, el('b', { textContent: 'Receipt rejected' }), el('span', { textContent: errorText(e) })))
  }
}

async function reimburse() {
  const out = $('payResult')
  const { receipt, opened, result } = current
  try {
    out.replaceChildren(el('p', { textContent: 'Sending…' }))
    const signer = await treasurerSigner()
    const pub = publicClient()
    const key = await claimKey(await claimSecret(signer), receipt)
    const args = [key, result.memo.payee, BigInt(opened.zatoshi), keccak256(`0x${opened.receiver}`)]
    // Simulate first, so a second claim is refused with a reason and costs nothing.
    await pub.simulateContract({ address: deployment.pool, abi: poolAbi, functionName: 'reimburse', args, account: signer.wallet.account })
    const hash = await signer.wallet.writeContract({ address: deployment.pool, abi: poolAbi, functionName: 'reimburse', args })
    const rec = await pub.waitForTransactionReceipt({ hash })
    if (rec.status !== 'success') throw new Error('the transaction reverted')
    const [attestation, balance] = await Promise.all([
      pub.readContract({ address: deployment.pool, abi: poolAbi, functionName: 'claimed', args: [key] }),
      pub.readContract({ address: deployment.token, abi: tokenAbi, functionName: 'balanceOf', args: [result.memo.payee] }),
    ])
    out.replaceChildren(
      el('p', { className: 'good', textContent: 'Reimbursed once.' }),
      el('dl', {},
        el('dt', { textContent: deployment.local ? 'Transaction (local fork)' : 'Transaction' }),
        el('dd', {}, deployment.local ? hash : el('a', { href: `https://testnet.bscscan.com/tx/${hash}`, textContent: hash, target: '_blank', rel: 'noopener' })),
        el('dt', { textContent: 'BNB Attestation Service record' }), el('dd', { textContent: attestation }),
        el('dt', { textContent: 'Payee balance' }), el('dd', { textContent: `${formatUnits(balance, 6)} tUSD (valueless demo token)` }),
      ))
  } catch (e) {
    out.replaceChildren(el('p', { className: 'bad', textContent: `Refused: ${errorText(e)}` }))
  }
}

async function main() {
  config = await json('config.json')
  deployment = (await json('deployment.local.json')) || (await json('deployment.testnet.json'))
  core = await loadCore('tearoff.wasm')
  $('mode').textContent = !deployment ? 'No pool deployed: receipts can be opened, not paid.'
    : deployment.local ? 'BNB side: LOCAL FORK of BSC testnet (not the public chain). Zcash side: public testnet.'
    : 'BNB side: BSC testnet. Zcash side: public testnet.'
  $('poolAddr').textContent = deployment?.pool ?? 'not deployed'
  $('merchant').textContent = config.merchants[0]?.address ?? ''
  $('payee').oninput = memoPreview
  $('noir').onclick = payWithNoir
  $('tear').onclick = tearOff
  $('open').onclick = openReceipt
  $('pay').onclick = reimburse
  $('flip').onclick = () => {
    const v = $('receipt').value.trim()
    $('receipt').value = v.slice(0, -1) + (v.endsWith('0') ? '1' : '0')
    openReceipt()
  }
  const example = await json('example.json')
  $('example').hidden = !example
  $('example').onclick = () => { $('receipt').value = example.receipt; openReceipt() }
  memoPreview()
  const linked = location.hash.match(/#r=(.+)$/)?.[1]
  if (linked) { $('receipt').value = linked; openReceipt() }
  document.body.dataset.ready = '1'
}

main().catch((e) => { $('mode').textContent = `Could not start: ${e.message}` })
