import {
  createPublicClient, createWalletClient, createTestClient, custom, http, defineChain,
  fallback, formatUnits, parseUnits, parseAbi, BaseError, decodeAbiParameters, parseAbiParameters, getAddress, isAddress,
} from 'viem'
import { getNoirWallet } from '@noir-wallet/sdk'
import { BATCH_LIMIT, markDuplicates, splitReceipts, toCsv, totals } from './batch.js'
import { loadCore } from './core.js'
import { getCompactBlock, getTransaction, latestHeight, hexToBytes } from './lightwalletd.js'
import { BACKSTOP_ABI, STATES, buildProof } from './backstop.js'
import { crossCheck, nodeBlock } from './onchain.js'
import { connect, requireGas } from './wallet.js'
import { checks, claimKey, commitment, decodeReceipt, encodeReceipt, memoFor, quote } from './protocol.js'

const poolAbi = parseAbi([
  'function reimburse(bytes32 claimKey,address payee,uint256 amount,bytes32 commitment) returns (bytes32)',
  'function claimed(bytes32) view returns (bytes32)',
  'function records(uint256) view returns (bytes32)',
  'function recordCount() view returns (uint256)',
  'error NotTreasurer()', 'error AlreadyClaimed()', 'error BadAmount()', 'error TransferFailed()',
])
const tokenAbi = parseAbi(['function balanceOf(address) view returns (uint256)'])
const basAbi = parseAbi(['function getAttestation(bytes32) view returns ((bytes32 uid,bytes32 schema,uint64 time,uint64 expirationTime,uint64 revocationTime,bytes32 refUID,address recipient,address attester,bool revocable,bytes data))'])
const recordData = parseAbiParameters('bytes32 claimKey,address payee,uint256 amount,bytes32 commitment')

const $ = (id) => document.getElementById(id)
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props)
  n.append(...kids)
  return n
}
async function copyText(button, text) {
  try {
    await navigator.clipboard.writeText(text)
    button.textContent = 'Copied'
  } catch {
    // No clipboard (plain http on a LAN) or it was refused: show the text so it can still be copied by hand.
    button.textContent = 'Copy failed'
    window.prompt('Copying failed. Select and copy this:', text)
  }
}
const zec = (zatoshi) => formatUnits(BigInt(zatoshi), 8)
const short = (s) => `${s.slice(0, 10)}…${s.slice(-8)}`
const errorText = (e) => (e instanceof BaseError ? e.shortMessage + (e.walk((x) => x.data?.errorName)?.data?.errorName ? ` (${e.walk((x) => x.data?.errorName).data.errorName})` : '') : e.message)
const errorName = (e) => e?.walk?.((x) => x.data?.errorName)?.data?.errorName

let config, deployment, core, example

async function json(url) {
  const res = await fetch(url, { cache: 'no-store' })
  return res.ok ? res.json() : null
}

/** The public testnet addresses. null only when the file is not there: a failed read must not pass for "no pool". */
async function testnetDeployment() {
  try {
    const res = await fetch('deployment.testnet.json', { cache: 'no-store' })
    if (res.status === 404) return null
    if (res.ok) return await res.json()
  } catch {}
  throw new Error('Could not load the BNB pool addresses from deployment.testnet.json. Reload the page to try again.')
}

function chain() {
  return defineChain({
    id: 97, name: 'BSC testnet',
    nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
    rpcUrls: { default: { http: [deployment.rpc || config.rpc] } },
    blockExplorers: { default: { name: 'BscScan testnet', url: 'https://testnet.bscscan.com' } },
  })
}
/** The practice chain is an object in this tab; the local fork and the public testnet are reached over HTTP. */
let practice
/** The public testnet is asked at the page's own node first, then at others, so one dead node does not stop the page. */
const wire = () => (practice ? custom(practice, { retryCount: 0 }) : deployment.local || deployment.rpc ? http() : fallback([config.rpc, ...(config.rpcFallbacks ?? [])].map((u) => http(u, { timeout: 8000, retryCount: 0 })), { retryCount: 0 }))
const publicClient = () => createPublicClient({ chain: chain(), transport: wire(), ...(practice && { pollingInterval: 50 }) })
const place = () => (deployment.practice ? 'practice copy in this tab' : deployment.local ? 'local fork' : 'BSC testnet')

async function transaction(txid) {
  const [tx, tip] = await Promise.all([getTransaction(config.lightwalletd, txid), latestHeight(config.lightwalletd)])
  return { ...tx, tip }
}

// One full-node answer per block for the whole page: the public gateway allows very few calls.
const blocks = new Map()
function cached(height) {
  if (!blocks.has(height)) {
    blocks.set(height, nodeBlock(config.fullNode, height).catch((e) => { blocks.delete(height); throw e }))
  }
  return blocks.get(height)
}

/**
 * The practice copy must not stop because the public full node is busy or down. For the example payment the page then uses
 * its own copy of that block. crossCheck re-hashes it like any other and compares it with lightwalletd; the row says where it came from.
 */
async function blockFor(height, tip) {
  try {
    return await cached(height)
  } catch (e) {
    const saved = practice && (await json('saved-block.json'))
    if (!saved || saved.height !== height) throw e
    return { ...saved, confirmations: tip - height + 1, saved: errorText(e) }
  }
}

/** The second, independent look at the chain. Never throws: a failure becomes a failing row. */
async function onChain(receipt, tx) {
  const opens = (raw) => {
    try { core({ op: 'open', tx: raw, pool: receipt.pool, index: receipt.index, ock: receipt.ock }); return true } catch { return false }
  }
  if (!(tx.height > 0)) return { rows: [], facts: {} } // not mined: the "Mined" row already fails
  try {
    const compact = await getCompactBlock(config.lightwalletd, tx.height)
    let node = null, nodeError
    try { node = await blockFor(tx.height, tx.tip) } catch (e) { nodeError = errorText(e) }
    if (node && node.hash !== compact.hash) blocks.delete(tx.height) // ask again next time, in case of a reorg
    return await crossCheck({ ...receipt, raw: tx.raw, height: tx.height, compact, node, nodeError, opens, minConfirmations: config.minConfirmations })
  } catch (e) {
    return { facts: {}, rows: [{ id: 'onchain', ok: false, unavailable: true, label: 'Second look at the chain', detail: `not completed: ${errorText(e)}` }] }
  }
}

// ---------- one long flow at a time ----------

const BUSY_IDS = ['tour', 'practice', 'example', 'exampleKey', 'flip', 'open', 'pay', 'batchCheck', 'batchExample',
  'contractCheck', 'openClaim', 'backstopPay', 'objectSend', 'noir', 'noirPayee', 'tear', 'tearNoir',
  'receipt', 'batch', 'payee', 'amount', 'txid', 'ufvk', 'backstopReason']
let busyCount = 0, busySaved
function setBusy(on) {
  if (on) {
    if (busyCount++ > 0) return
    busySaved = new Map(BUSY_IDS.map((id) => [id, $(id).disabled]))
    for (const id of BUSY_IDS) $(id).disabled = true
    return
  }
  if (--busyCount > 0) return
  for (const id of BUSY_IDS) $(id).disabled = busySaved.get(id)
  // These four follow the state the flow left behind, not the state it found.
  $('pay').disabled = !(current && !current.paid && !current.held && !sending() && current.rows?.every((r) => r.ok) && current.claim?.state !== 'paid')
  $('openClaim').disabled = $('backstopOpen').hidden
  $('backstopPay').disabled = $('backstopPay').hidden
  $('objectSend').disabled = $('backstopObject').hidden
}
// A pending wallet or batch request can finish while the replay still holds the controls.
function setControlDisabled(id, disabled) {
  if (busyCount) busySaved.set(id, disabled)
  else $(id).disabled = disabled
}
async function withBusy(run) {
  setBusy(true)
  try { return await run() } finally { setBusy(false) }
}
/** For buttons created while a flow runs (hand it over, try again, start over): they wait like the rest. */
const guarded = (fn) => (...args) => (busyCount ? undefined : fn(...args))

// ---------- 1. payer ----------

/** EIP-55: mixed case carries a checksum, one case carries none. A warning, never a block: the address is the contributor's to judge. */
function payeeState(payee) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(payee)) return { ok: false, why: payee ? 'That is not a BNB Chain address yet: 0x plus 40 hex characters.' : '' }
  if (/^0x0{40}$/.test(payee)) return { ok: false, why: 'The pool cannot pay the zero address. Enter your BNB Chain address.' }
  const hex = payee.slice(2)
  if (hex === hex.toLowerCase() || hex === hex.toUpperCase()) {
    return { ok: true, why: `Warning: no EIP-55 checksum (all ${hex === hex.toLowerCase() ? 'lower' : 'upper'} case), so a typo cannot be caught. Compare every character with your wallet before paying. With its checksum this address is ${getAddress(payee)}.` }
  }
  if (!isAddress(payee, { strict: true })) {
    return { ok: true, why: `Warning: the EIP-55 checksum in this address does not match, so a character may be wrong. Copy it from your wallet again before paying; with a matching checksum it would be ${getAddress(payee)}.` }
  }
  return { ok: true, why: 'EIP-55 checksum ok.' }
}

// Check precision before parseUnits, which rounds extra digits. Preview and send use the same quote.
function paymentQuote() {
  const amount = $('amount').value.trim()
  if (!/^(?:\d+(?:\.\d{0,8})?|\.\d{1,8})$/.test(amount) || parseUnits(amount, 8) === 0n) {
    return { error: 'Enter the amount in TAZ first. Use a positive number with at most 8 decimals.' }
  }
  const reimbursement = quote(parseUnits(amount, 8), deployment.tokensPerZec)
  if (!reimbursement) return { error: 'This amount is too small for a reimbursement. Enter a larger amount.' }
  const cap = BigInt(deployment.maxPerClaim)
  if (reimbursement > cap) {
    return { error: `Warning: ${amount} TAZ at this rate is ${formatUnits(reimbursement, 6)} tUSD, over the pool cap of ${formatUnits(cap, 6)} tUSD per claim. This payment cannot be reimbursed at all. Enter a smaller amount.` }
  }
  return { amount, reimbursement }
}

function memoPreview() {
  const payee = $('payee').value.trim()
  const state = payeeState(payee)
  $('memo').textContent = state.ok && deployment ? memoFor(deployment.pool, payee) : 'enter your BNB Chain address'
  $('payeeCheck').textContent = state.ok
    ? `${state.why} Reimbursement will go to ${payee}.`
    : state.why || 'The reimbursement will go to the address you enter here. Check it before paying: a shielded payment cannot be taken back.'
  // What this payment should come back as, at the pool's own rate and cap, before any money moves.
  if (!deployment) { $('expected').textContent = ''; return }
  const { amount, reimbursement, error } = paymentQuote()
  $('expected').textContent = error ?? `Paying ${amount} TAZ should be reimbursed as ${formatUnits(reimbursement, 6)} tUSD${state.ok ? ` to ${payee}` : ''}.`
}

function noirWallet() {
  const wallet = getNoirWallet()
  if (!wallet) {
    throw new Error(location.hostname === '127.0.0.1'
      ? 'Noir Wallet does not run on 127.0.0.1. Open this page at http://localhost instead.'
      : 'Noir Wallet is not installed in this browser. Paste the transaction id and viewing key below instead.')
  }
  return wallet
}

/** Asks for a connection only when this page has none: connect() always opens the wallet's account window. */
async function noirTestnet(wallet) {
  const account = (await wallet.zcash.getAccounts().catch(() => null)) ?? (await wallet.zcash.connect())
  if (account?.shielded?.startsWith('u1')) throw new Error('Noir Wallet is on mainnet. Switch it to Testnet Mode; this demo is testnet only.')
}

// An address lookup and a payment must not overlap or replace each other's status.
async function askNoir(run) {
  if ($('noir').disabled) return
  $('noir').disabled = $('noirPayee').disabled = true
  $('amount').readOnly = $('payee').readOnly = true
  try {
    await run(noirWallet(), $('noirStatus'))
  } catch (e) {
    $('noirStatus').textContent = errorText(e)
  } finally {
    setControlDisabled('noir', false)
    setControlDisabled('noirPayee', false)
    $('amount').readOnly = $('payee').readOnly = false
  }
}

const payWithNoir = () => askNoir(async (wallet, out) => {
  const payee = $('payee').value.trim()
  const state = payeeState(payee)
  if (!deployment) throw new Error('No reimbursement pool is deployed here. Nothing was sent.')
  if (!state.ok) throw new Error(state.why || 'Enter your BNB Chain address first.')
  const { amount, error } = paymentQuote()
  if (error) throw new Error(`${error} Nothing was sent.`)
  const memo = memoFor(deployment.pool, payee)
  out.textContent = `Paying ${amount} TAZ to ${config.merchants[0].label}. The memo names payee ${payee}. ${state.why} Waiting for Noir Wallet. Unlock it and answer its window.`
  await noirTestnet(wallet)
  const txid = await wallet.zcash.sendTransaction({
    to: config.merchants[0].address, amount, memo, fundingSource: 'shielded',
  })
  $('txid').value = txid
  dropReceipts()
  out.textContent = `Broadcast ${txid}. Next: Tear off with Noir Wallet, below. A block takes about 75 seconds.`
})

const payeeFromNoir = () => askNoir(async (wallet, out) => {
  const evm = wallet.ethereum
  if (!evm) throw new Error('This Noir Wallet has no BNB Chain account enabled. Type the address instead.')
  out.textContent = 'Waiting for Noir Wallet: unlock it and answer its window.'
  const [account] = await evm.request({ method: 'eth_requestAccounts' })
  if (!account) throw new Error('This Noir Wallet gave no BNB Chain account. Type the address instead.')
  $('payee').value = account
  memoPreview()
  out.textContent = 'BNB address taken from Noir Wallet.'
})

let receiptsRun = 0

/** Takes receipts made for an earlier transaction id or key off the screen, so they cannot be handed over by mistake. */
function dropReceipts() {
  $('receipts').replaceChildren()
  return ++receiptsRun
}

/** The viewing key is used for this one derivation and is never stored or sent. */
async function makeReceipts(ufvkSource) {
  const box = $('receipts')
  const run = dropReceipts()
  let used
  try {
    const txid = $('txid').value.trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error('Enter the 64-character Zcash transaction id of your payment.')
    const ufvk = used = await ufvkSource()
    if (run !== receiptsRun) return
    if (!ufvk) throw new Error('Enter the viewing key of the wallet that paid.' + (example ? ' You can also load the example key.' : ''))
    box.replaceChildren(el('p', { textContent: 'Fetching the transaction…' }))
    const { raw } = await transaction(txid)
    if (run !== receiptsRun) return
    const { outputs } = core({ op: 'disclose', tx: raw, ufvk })
    const payments = outputs.filter((o) => !o.change)
    if (!payments.length) {
      throw new Error('This viewing key sent no Orchard or Ironwood payment in that transaction. Pay from a shielded (Orchard/Ironwood) balance.')
    }
    box.replaceChildren(...payments.map((o) => {
      const receipt = encodeReceipt({ txid, ...o })
      const link = `${location.href.split('#')[0]}#r=${receipt}`
      return el('div', { className: 'stub' },
        el('strong', { textContent: `${zec(o.zatoshi)} TAZ` }),
        el('div', { textContent: `memo: ${o.memo || '(none)'}` }),
        el('textarea', { readOnly: true, rows: 3, value: receipt, id: 'receiptOut' }),
        el('button', { id: 'copyLink', textContent: 'Copy link', onclick: (e) => copyText(e.target, link) }),
        el('button', { id: 'hand', textContent: 'Hand it to the treasurer', onclick: guarded(() => { $('receipt').value = receipt; openReceipt() }) }),
      )
    }))
  } catch (e) {
    if (run !== receiptsRun) return
    box.replaceChildren(el('p', { className: 'bad', textContent: errorText(e) }))
  } finally {
    // A key typed while this ran belongs to the next try and stays in the box.
    if (run === receiptsRun || $('ufvk').value.trim() === used) $('ufvk').value = ''
  }
}

const tearOff = () => makeReceipts(async () => $('ufvk').value.trim())
const tearOffWithNoir = () => makeReceipts(async () => {
  const wallet = noirWallet()
  await noirTestnet(wallet)
  try {
    return await wallet.zcash.exportViewingKey()
  } catch (e) {
    throw new Error(`Noir Wallet did not give a viewing key (${e.message}). Paste it below instead.`)
  }
})

// ---------- 2. treasurer ----------

let current
/** Receipts whose Reimburse is under way, with the deployment it was sent to. Reopening one must not arm the button again. */
const paying = new Map()
const sending = () => Boolean(current) && paying.get(encodeReceipt(current.receipt)) === deployment
/** How the last Reimburse of a receipt ended, when it has to stay off: a reading begun before that end must not arm it. */
const ended = new Map()

const read = (functionName, args = []) => publicClient().readContract({ address: deployment.pool, abi: poolAbi, functionName, args })
const explorer = (kind, value) => (deployment.local || !value ? el('span', { textContent: value }) :
  el('a', { href: `https://testnet.bscscan.com/${kind}/${value}`, textContent: value, target: '_blank', rel: 'noopener' }))

async function record(uid) {
  const a = await publicClient().readContract({ address: deployment.bas, abi: basAbi, functionName: 'getAttestation', args: [uid] })
  const [key, payee, amount, committed] = decodeAbiParameters(recordData, a.data)
  return { uid, key, payee, amount, committed, attester: a.attester, schema: a.schema, time: Number(a.time) }
}

let ledgerRun = 0
async function showLedger() {
  if (!deployment) return
  const run = ++ledgerRun
  const list = $('ledger')
  try {
    const count = Number(await read('recordCount'))
    const last = []
    for (let i = count - 1; i >= 0 && i >= count - 5; i--) last.push(await record(await read('records', [BigInt(i)])))
    const funds = await publicClient().readContract({ address: deployment.token, abi: tokenAbi, functionName: 'balanceOf', args: [deployment.pool] })
    const { backstop } = deployment
    const kept = backstop && await publicClient().readContract({ address: deployment.token, abi: tokenAbi, functionName: 'balanceOf', args: [backstop.address] })
    if (run !== ledgerRun) return
    $('ledgerHead').textContent = `${count} reimbursement(s) on record${count > 5 ? '; the most recent 5 are listed below' : ''}. ${formatUnits(funds, 6)} tUSD left in the pool.` +
      (backstop ? ` The backstop pays from its own fund and leaves no record here: ${formatUnits(kept, 6)} tUSD left in it.` : '')
    list.replaceChildren(...last.map((r) => el('li', {},
      el('b', { textContent: `${formatUnits(r.amount, 6)} tUSD to ${short(r.payee)}` }),
      el('span', { textContent: `${new Date(r.time * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC, BAS record ${short(r.uid)}` }))))
    $('ledgerBox').hidden = false
  } catch (e) {
    if (run !== ledgerRun) return
    $('ledgerHead').textContent = `Ledger not reachable: the BNB Chain RPC (the BSC testnet node this page asks) did not answer (${errorText(e)}). Wait a minute, or try another network connection, then reload.`
    $('ledgerBox').hidden = false
  }
}

const utc = (t) => `${new Date(t * 1000).toISOString().slice(0, 19).replace('T', ' ')} UTC`

/** The values just checked, and the two commands that fetch them without this page. */
function showHandCheck(receipt, facts) {
  if (!facts.blockHash) return
  const call = (method, params) => `curl -s ${config.fullNode} -H 'content-type: application/json' -d '${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}'`
  $('handFacts').replaceChildren(...[
    ['Zcash txid', receipt.txid], ['Block', `${facts.height} (${utc(facts.time)})`], ['Block hash', facts.blockHash],
    ['Confirmations', String(facts.confirmations)], ['Merkle root', facts.merkleRoot],
    [`Output ${receipt.index} (${receipt.pool}) commitment cmx`, facts.cmx], ['Ephemeral key', facts.epk],
  ].flatMap(([k, v]) => [el('dt', { textContent: k }), el('dd', { textContent: v ?? '(not found)' })]))
  $('handCmds').textContent = [
    `${call('getblock', [String(facts.height), 1])} | grep -oE '"(hash|merkleroot|confirmations)": ?[^,]+'`,
    `${call('getrawtransaction', [receipt.txid, 1])} | grep -oE '"(blockhash|cmx|ephemeralKey)": ?"[0-9a-f]+"'`,
  ].join('\n\n')
  $('handCheck').hidden = false
}

/** The button that asks for the same money again, and the place for the answer. */
const secondClaim = () => [
  el('button', { id: 'again', className: 'ghost small', textContent: 'Try to claim it again (dry run)', onclick: guarded(async () => {
    const out = $('againResult')
    out.textContent = 'Asking the pool…'
    try { out.textContent = `Second claim: ${await trySecondClaim(current)}` } catch (e) { out.textContent = errorText(e) }
  }) }),
  el('p', { id: 'againResult', className: 'fine', textContent: 'Simulated with eth_call from the treasurer address. Nothing is signed or sent.' }),
]

/** Reads the BAS record of an already paid output and checks it against what this receipt opens. */
async function showRecord(uid, receipt, opened, facts = {}) {
  const r = await record(uid)
  const matches = r.attester.toLowerCase() === deployment.pool.toLowerCase() && r.schema === deployment.schema &&
    r.key === (await claimKey(receipt)) && r.committed === (await commitment(receipt, opened))
  const done = deployment.reimbursement?.claimKey === r.key ? deployment.reimbursement.tx : undefined
  if (current?.receipt !== receipt) return
  $('payResult').replaceChildren(
    el('p', { className: 'good', textContent: 'Already reimbursed. The pool will not pay this output again.' }),
    el('dl', {},
      el('dt', { textContent: 'BNB Attestation Service record' }), el('dd', {}, r.uid),
      el('dt', { textContent: 'Record matches this receipt' }),
      el('dd', { id: 'recordMatch', textContent: matches ? `yes: ${formatUnits(r.amount, 6)} tUSD to ${r.payee}` : 'NO: do not trust this record' }),
      ...(facts.time ? [el('dt', { textContent: 'Order of events' }), el('dd', { id: 'order',
        textContent: `${r.time >= facts.time ? 'ok' : 'NO'}: Zcash block ${utc(facts.time)}, BNB record ${utc(r.time)}` })] : []),
      ...(done ? [el('dt', { textContent: 'Reimbursement transaction' }), el('dd', {}, explorer('tx', done))] : []),
    ),
    ...secondClaim())
}

/**
 * Asks the pool, with eth_call from the treasurer's address, what a second claim would do. Nothing is
 * signed or sent, so any visitor can run it. The same call with an unused key is the control: it shows
 * the refusal comes from the used claim key and not from something else.
 */
async function trySecondClaim({ receipt, opened, result, amount }) {
  const pub = publicClient()
  const committed = await commitment(receipt, opened)
  const call = (key) => pub.simulateContract({
    address: deployment.pool, abi: poolAbi, functionName: 'reimburse',
    args: [key, result.memo.payee, amount, committed], account: deployment.treasurer,
  })
  let refusal
  try { await call(await claimKey(receipt)) } catch (e) { refusal = e.walk?.((x) => x.data?.errorName)?.data?.errorName ?? errorText(e) }
  if (refusal !== 'AlreadyClaimed') throw new Error(refusal ? `the second claim could not be checked: ${refusal}` : 'the pool would pay this output twice')
  const unused = `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)), (x) => x.toString(16).padStart(2, '0')).join('')}`
  await call(unused)
  return 'refused by the pool contract (AlreadyClaimed). The same call with an unused claim key would go through.'
}

// ---------- 3. no answer from the treasurer: the contract checks the payment itself ----------

// Without a deployed backstop the page still shows the check: a BSC testnet node is handed the contract's bytecode
// (lent.json) for that one read-only call. No claim can be opened that way, and the page says so.
let lent
const askBackstop = async (functionName, args = []) => {
  if (!deployment.backstop) lent ??= await json('lent.json')
  const at = deployment.backstop ?? lent
  return publicClient().readContract({ address: at.address, abi: BACKSTOP_ABI, functionName, args, stateOverride: at.stateOverride })
}
const span = (seconds) => (seconds % 86400 === 0 ? `${seconds / 86400} day(s)` : seconds % 3600 === 0 ? `${seconds / 3600} hour(s)` : `${Math.ceil(seconds / 60)} minute(s)`)

/** What the backstop knows about a claim key: {state, payee, payableAt, amount}. */
async function backstopClaim(key) {
  if (!deployment?.backstop) return { state: 'none' }
  const [payee, payableAt, state, amount] = await askBackstop('claims', [key])
  return { state: STATES[state], payee, payableAt: Number(payableAt), amount }
}

const proofFor = async ({ receipt, raw, facts }) => {
  if (!facts?.height) throw new Error('The Zcash block could not be fetched just now. Open the receipt again in a minute.')
  return buildProof({ receipt, raw, node: await blockFor(facts.height, facts.height) })
}
const merchantIndex = (opened) => {
  const i = config.merchants.findIndex((m) => m.receiver === opened.receiver)
  if (i < 0) throw new Error('This payment did not go to a listed merchant.')
  return BigInt(i)
}

/** A free read: a BNB Chain node runs the contract on the Zcash bytes and returns what it found. */
async function contractCheck(item) {
  const [key, payee, amount, seen] = await askBackstop('check', [await proofFor(item), merchantIndex(item.opened)])
  const { receipt, opened, result } = item
  if (key !== (await claimKey(receipt)) || seen.txid !== `0x${receipt.txid}` || String(seen.zatoshi) !== opened.zatoshi ||
    payee.toLowerCase() !== result.memo.payee.toLowerCase()) throw new Error('the contract read something else than this browser')
  return { payee, amount, blockHash: seen.blockHash.slice(2), time: Number(seen.blockTime), zatoshi: seen.zatoshi }
}

const backstopSay = (...nodes) => $('backstopResult').replaceChildren(...nodes)
/** An answer that comes back after the box has moved on is still shown, but not as if it were about what is there now. */
const about = (pressedFor) => (pressedFor && $('receipt').value.trim() !== pressedFor
  ? [el('p', { className: 'fine', textContent: 'About the receipt that was in the box when you pressed the button, not the one there now.' })]
  : [])
const backstopRow = (label, detail) => el('li', { className: 'ok' }, el('b', { textContent: label }), el('span', { textContent: detail }))

async function needReceipt() {
  if (!current) {
    if (!$('receipt').value.trim() && example) $('receipt').value = example.receipt
    await openReceipt()
  }
  if (!current) throw new Error('This receipt does not open; see step 2.')
  return current
}

async function runContractCheck() {
  $('contractCheck').disabled = true
  let item
  try {
    if (!example && !$('receipt').value.trim()) return backstopSay('Paste a receipt in step 2 first.')
    backstopSay(el('p', { textContent: 'Handing the Zcash block and transaction to the contract…' }))
    item = await needReceipt()
    const seen = await contractCheck(item)
    if (current !== item) return backstopSay()
    backstopSay(el('ul', { className: 'checks', id: 'contractRows' },
      backstopRow('Zcash block accepted by the contract', `${seen.blockHash}: valid Equihash (200, 9) solution, hash within its target`),
      backstopRow('Transaction found in that block', 'id recomputed from its bytes, Merkle path followed to the header'),
      backstopRow('Shielded output opened by the contract', `${zec(seen.zatoshi)} TAZ to ${item.result.merchant.label}, decrypted on BNB Chain with the one-output key`),
      backstopRow('Amount and receiver are the ones Zcash accepted', 'the note commitment, recomputed in Solidity, equals the one in the transaction'),
      backstopRow('Payee taken from the memo', `${seen.payee}, ${formatUnits(seen.amount, 6)} tUSD`)))
    await showBackstop()
  } catch (e) {
    // A refusal of the last receipt is not said about the one now in the box.
    if (item && current !== item) return backstopSay()
    // An empty answer ("0x") is a node that never ran the contract, not the contract refusing the payment.
    const unreachable = /returned no data|fetch|HTTP|RPC|timed out|timeout|lightwalletd|full node/i.test(errorText(e))
    backstopSay(el('p', { className: 'bad', textContent: unreachable
      ? `The contract could not be asked just now: ${errorText(e)} Wait a minute and try again; this says nothing about the payment.`
      : `Not accepted: ${errorText(e)}` }))
  } finally {
    $('contractCheck').disabled = false
  }
}

/** Where a claim without the treasurer stands, and the one thing each side can do about it. */
async function showBackstop(knownClaim) {
  if (!deployment?.backstop) return
  try {
    await showClaim(knownClaim)
  } catch (e) {
    // The receipt itself is fine; only this part could not be read.
    $('backstopState').textContent = `The backstop could not be read just now: the BNB Chain RPC did not answer (${errorText(e)}). Wait a minute and open the receipt again.`
  }
}

async function showClaim(knownClaim) {
  const box = $('backstopState')
  $('backstopOpen').hidden = $('backstopPay').hidden = $('backstopObject').hidden = true
  const item = current
  if (!item) return box.replaceChildren()
  const claim = knownClaim ?? await backstopClaim(await claimKey(item.receipt))
  if (current !== item) return
  current.claim = claim
  // The practice copy has one payment: when its story is over, offer a new one for the ending not seen yet.
  const again = () => { if (deployment.practice) box.append(' ', el('button', { id: 'practiceAgain', className: 'ghost small', textContent: 'Start over with a fresh copy', onclick: guarded(startPractice) })) }
  if (current.paid && claim.state !== 'waiting') box.textContent = 'The treasurer already reimbursed this payment, so no claim can be opened for it.'
  else if (claim.state === 'none') {
    box.textContent = 'No claim is open for this payment.'
    $('backstopOpen').hidden = false
    $('openClaim').disabled = false
  } else if (claim.state === 'waiting') {
    const due = Number((await publicClient().getBlock()).timestamp) >= claim.payableAt
    if (current !== item) return
    box.textContent = `Claim open: ${formatUnits(claim.amount, 6)} tUSD to ${claim.payee}. ` +
      (current.paid ? 'The treasurer has reimbursed it since, so this claim will pay nothing; triggering it only frees the money set aside.'
        : due ? 'The time to object is over; anyone can trigger the payout.' : `The treasurer can object until ${utc(claim.payableAt)}; after that anyone can trigger the payout.`) +
      (current.paid ? '' : ' The treasurer can still reimburse from the pool in step 2 instead; that closes this claim without a second payout.')
    $('backstopPay').hidden = !due && !deployment.local
    $('backstopPay').disabled = $('backstopPay').hidden
    $('backstopPay').textContent = due ? 'Trigger the payout' : `Skip the waiting time and trigger the payout (${place()} only)`
    $('backstopObject').hidden = due
    $('objectSend').disabled = due
  } else if (claim.state === 'objected') box.textContent = 'The treasurer objected to this claim, so the backstop will not pay it. The reason is public on BNB Chain. The treasurer can still change their mind and reimburse from the pool in step 2.'
  else box.textContent = `Settled through the backstop: ${formatUnits(claim.amount, 6)} tUSD, payee ${claim.payee}.`
  if (claim.state === 'objected' || claim.state === 'paid' || current.paid && claim.state !== 'waiting') again()
}

/**
 * Once a transaction is out, a failed read is not a refusal: it may still go through. Says so, with the hash,
 * instead of "Refused".
 */
const unconfirmed = (hash, e) => [
  el('p', { className: 'bad', textContent: `Sent, but this page could not confirm the result: ${errorText(e)}. It may have gone through. Check the transaction, then press Open receipt to see what BNB Chain says.` }),
  el('dl', {}, el('dt', { textContent: deployment.local ? `Transaction (${place()})` : 'Transaction' }), el('dd', {}, explorer('tx', hash))),
]

/** Opening and paying can be sent by anyone, so any BNB Chain account will do. */
async function anySigner() {
  if (deployment.local) {
    const account = '0x000000000000000000000000000000000000bEEF'
    const local = createTestClient({ chain: chain(), mode: 'anvil', transport: wire() })
    await local.setBalance({ address: account, value: 10n ** 18n })
    await local.impersonateAccount({ address: account })
    return createWalletClient({ chain: chain(), transport: wire(), account })
  }
  const provider = getNoirWallet()?.ethereum ?? window.ethereum
  if (!provider) throw new Error('No BNB Chain wallet found in this browser. Install one (for example Noir Wallet or MetaMask), get a little tBNB from the faucet and press the button again.')
  return connect(provider, chain())
}

async function backstopSend(button, functionName, argsOf, signer = anySigner) {
  button.disabled = true
  const pressedFor = $('receipt').value.trim()
  let sent // the hash of a transaction that is out and has not been seen to revert
  try {
    const args = await argsOf()
    backstopSay(el('p', { textContent: 'Sending…' }))
    const wallet = await signer()
    const pub = publicClient()
    const call = { address: deployment.backstop.address, abi: BACKSTOP_ABI, functionName, args, account: wallet.account }
    await pub.simulateContract(call)
    if (!deployment.local) await requireGas(pub, wallet.account.address, () => pub.estimateContractGas(call))
    // As for Reimburse: nothing is sent for a receipt that is no longer in the box. (With an empty box, needReceipt
    // fills in the example, which is then what was pressed for.)
    if (pressedFor && $('receipt').value.trim() !== pressedFor) throw new Error('the receipt changed, so nothing was sent')
    const hash = sent = await wallet.writeContract(call)
    if ((await pub.waitForTransactionReceipt({ hash })).status !== 'success') { sent = undefined; throw new Error('the transaction reverted') }
    // A claim the pool paid in the meantime is closed without a second payout.
    // Which of the two happened is only a read: if it gets no answer, the transaction is still confirmed.
    const released = functionName === 'pay' && await read('claimed', args).then((uid) => BigInt(uid) > 0n, () => undefined)
    const done = released === undefined ? 'The claim is closed. Whether it paid out, or the treasurer had already reimbursed this payment, could not be read just now; open the receipt again to see.'
      : released ? 'Closed without paying: the treasurer had already reimbursed this payment. It was paid once.' : { open: 'Claim opened. The contract checked the Zcash payment itself; the treasurer was not involved.',
      pay: 'Settled without the treasurer.', object: 'Objection recorded.' }[functionName]
    if (functionName === 'pay') batchOutdated()
    backstopSay(...about(pressedFor), el('p', { className: 'good', textContent: done }),
      el('dl', {}, el('dt', { textContent: deployment.local ? `Transaction (${place()})` : 'Transaction' }), el('dd', {}, explorer('tx', hash))))
    // Opening whatever is in the box now would also clear the answer above, hash and all.
    await Promise.all([about(pressedFor).length ? undefined : openReceipt(), showLedger()])
  } catch (e) {
    if (sent) {
      if (functionName === 'pay') batchOutdated(true)
      backstopSay(...about(pressedFor), ...unconfirmed(sent, e))
    }
    // The receipt that was pressed for has left the box: what is in it now is not opened on the visitor's behalf.
    else if (pressedFor && $('receipt').value.trim() !== pressedFor) {
      backstopSay(...about(pressedFor), el('p', { className: 'bad', textContent: `Refused: ${errorText(e)}` }))
      button.disabled = false // hidden until a receipt is opened again
      return
    } else {
      // The state may have moved under this button (someone else paid, objected, or opened the claim).
      // Re-read it first; only a button the refreshed state still offers may be pressed again.
      let refreshed = true
      try { if ($('receipt').value.trim()) await openReceipt(); else await showBackstop() } catch { refreshed = false }
      const terminal = ['AlreadyClaimed', 'AlreadyOpened', 'NotWaiting'].includes(errorName(e))
      button.disabled = !refreshed || terminal ||
        (button === $('openClaim') ? $('backstopOpen').hidden : button === $('backstopPay') ? $('backstopPay').hidden : $('backstopObject').hidden)
      backstopSay(el('p', { className: 'bad', textContent: `Refused: ${errorText(e)}` }),
        ...(refreshed ? [] : [el('p', { className: 'fine', textContent: 'The current state could not be re-read from the BNB Chain RPC just now, so this button stays off. Wait a minute, open the receipt again, and then decide.' })]))
      return
    }
  }
  button.disabled = button === $('openClaim') ? $('backstopOpen').hidden
    : button === $('backstopPay') ? $('backstopPay').hidden : $('backstopObject').hidden
}

const openClaim = () => backstopSend($('openClaim'), 'open', async () => {
  const item = await needReceipt()
  return [await proofFor(item), merchantIndex(item.opened)]
})
const payClaim = () => backstopSend($('backstopPay'), 'pay', async () => {
  const { claim, receipt } = await needReceipt()
  if (deployment.local) {
    const local = createTestClient({ chain: chain(), mode: 'anvil', transport: wire() })
    const now = Number((await publicClient().getBlock()).timestamp)
    if (now < claim.payableAt) {
      await local.increaseTime({ seconds: claim.payableAt - now })
      await local.mine({ blocks: 1 })
    }
  }
  return [await claimKey(receipt)]
})
const objectClaim = () => backstopSend($('objectSend'), 'object', async () => {
  const reason = $('backstopReason').value.trim()
  if (!reason) throw new Error('Write the reason first; it is published on BNB Chain.')
  return [await claimKey((await needReceipt()).receipt), reason]
}, treasurerSigner)

async function treasurerSigner() {
  if (deployment.local) {
    const test = createTestClient({ chain: chain(), mode: 'anvil', transport: wire() })
    await test.impersonateAccount({ address: deployment.treasurer })
    return createWalletClient({ chain: chain(), transport: wire(), account: deployment.treasurer })
  }
  const provider = getNoirWallet()?.ethereum ?? window.ethereum
  if (!provider) throw new Error('Connect the treasurer wallet (BSC testnet) to reimburse. No BNB Chain wallet was found in this browser.')
  return connect(provider, chain(), (account) => {
    if (account.toLowerCase() !== deployment.treasurer.toLowerCase()) {
      throw new Error(`Only the pool treasurer ${short(deployment.treasurer)} can reimburse; this wallet is on ${short(account)}. Switch the wallet to the treasurer account, or just verify the receipt and the ledger.`)
    }
  })
}

/** Everything checked about one receipt, for the single view and for a batch. Throws if the key opens nothing. */
async function inspect(receipt, tx) {
  const opened = core({ op: 'open', tx: tx.raw, pool: receipt.pool, index: receipt.index, ock: receipt.ock })
  // Without a deployment there is no pool to compare the memo with; that row is marked, not failed.
  const result = checks({ receipt, opened, height: tx.height, tip: tx.tip, deployment: deployment ?? {}, merchants: config.merchants, minConfirmations: config.minConfirmations })

  let amount, paid, poolError, claim
  const chainCheck = await onChain(receipt, tx)
  const rows = [...result.rows, ...chainCheck.rows]
  if (deployment) {
    try {
      amount = quote(opened.zatoshi, deployment.tokensPerZec)
      const key = await claimKey(receipt)
      const uid = await read('claimed', [key])
      if (BigInt(uid) > 0n) paid = uid
      // A backstop payout has no pool record. All views need the same answer before quoting a balance due.
      else try {
        claim = await backstopClaim(key)
      } catch (e) {
        rows.push({ ok: false, unavailable: true, label: 'Backstop on BNB Chain',
          detail: `The backstop could not be read. Try again in a minute. ${errorText(e)}` })
      }
      rows.push({ ok: amount > 0n && amount <= BigInt(deployment.maxPerClaim), label: 'Within the pool cap on BNB Chain', detail: `${formatUnits(amount, 6)} tUSD, cap ${formatUnits(BigInt(deployment.maxPerClaim), 6)}` })
    } catch (e) {
      poolError = `BNB Chain RPC not reachable (${errorText(e)}). Wait a minute, or try another network connection, then open the receipt again.`
      rows.push({ ok: false, label: 'Pool on BNB Chain', detail: poolError })
    }
  }
  return { opened, result, rows, amount, paid, poolError, claim, chain: chainCheck.facts }
}

/** Which check the screen is waiting for, and the receipt that step 3's answers on screen are about. */
let openRun = 0, shownFor = ''

/** Takes what was said about the last receipt off the screen. Returns the number a new check must still hold to show anything. */
function dropReceipt() {
  current = undefined
  $('pay').disabled = true
  $('pay').textContent = 'Reimburse'
  $('payResult').replaceChildren()
  $('checks').replaceChildren()
  $('seen').hidden = true
  $('handCheck').hidden = true
  $('backstopOpen').hidden = $('backstopPay').hidden = $('backstopObject').hidden = true
  $('backstopState').replaceChildren()
  if ($('receipt').value.trim() !== shownFor) {
    backstopSay()
    $('backstopReason').value = '' // written about the last receipt; Object would publish it on BNB Chain about this one
  }
  return ++openRun
}

/** "Copy link" hands out …#r=<receipt>; pasted into the box, that link means the receipt after #r=. */
const unlinked = (text) => text.trim().replace(/^https?:\/\/[^\s#]*#r=/, '')

async function openReceipt() {
  const list = $('checks')
  const run = dropReceipt()
  shownFor = $('receipt').value.trim()
  try {
    if (!$('receipt').value.trim()) throw new Error('Paste a receipt first.' + (example ? ' You can also press the example button at the top.' : ''))
    const receipt = decodeReceipt(unlinked($('receipt').value))
    list.replaceChildren(el('li', { textContent: 'Fetching the transaction…' }))
    const id = encodeReceipt(receipt), endedBefore = ended.get(id)
    const tx = await transaction(receipt.txid)
    if (run !== openRun) return
    const { opened, result, rows, amount, paid, poolError, claim, chain: facts } = await inspect(receipt, tx)
    if (run !== openRun) return

    list.replaceChildren(...rows.map((r) =>
      el('li', { className: r.ok ? 'ok' : r.na ? 'na' : 'bad' }, el('b', { textContent: r.label }), el('span', { textContent: r.detail }))))
    $('seenAmount').textContent = `${zec(opened.zatoshi)} TAZ`
    $('seenTo').textContent = result.merchant?.label ?? short(opened.address)
    $('seenMemo').textContent = opened.memo || '(none)'
    $('seen').hidden = false
    showHandCheck(receipt, facts)
    current = { receipt, opened, result, amount, raw: tx.raw, paid, rows, facts, poolError, claim }
    if (paid) {
      $('pay').textContent = 'Already reimbursed'
      await showRecord(paid, receipt, opened, facts)
    } else if (deployment) {
      if (!claim) return // The lookup failed. Its row explains why Reimburse stays disabled.
      $('pay').disabled = busyCount > 0 || !rows.every((r) => r.ok) || claim.state === 'paid'
      if (claim.state === 'paid') $('pay').textContent = 'Already paid through the backstop'
      else if (amount !== undefined) $('pay').textContent = `Reimburse ${formatUnits(amount, 6)} tUSD${claim.state === 'objected' ? ' (claim objected)' : ''}`
      if (sending()) {
        $('pay').disabled = true
        $('pay').textContent = 'Reimbursing…'
        $('payResult').replaceChildren(el('p', { textContent: 'A reimbursement for this receipt is still being sent from this page. Reimburse stays off until it ends.' }))
      }
      const end = ended.get(id)
      if (end !== endedBefore && end.deployment === deployment) {
        current.held = true
        $('pay').disabled = true
        $('pay').textContent = end.text
      }
    }
    await showBackstop(claim)
  } catch (e) {
    if (run !== openRun) return
    const unreachable = /lightwalletd|full node|RPC|fetch/i.test(errorText(e))
    list.replaceChildren(el('li', { className: 'bad' },
      el('b', { textContent: unreachable ? 'Could not check just now' : 'Receipt rejected' }),
      el('span', { textContent: errorText(e) })))
  }
}

// ---------- 2b. several receipts at once. Checking and exporting only; paying stays one by one. ----------

let batchRun = 0

async function batchRow({ line, text }, fetched) {
  const row = { line }
  let receipt, tx
  try { receipt = decodeReceipt(text) } catch (e) { return { ...row, status: 'rejected', reason: errorText(e) } }
  Object.assign(row, { txid: receipt.txid, pool: receipt.pool, shielded_pool: receipt.pool, index: receipt.index, output_index: receipt.index, text })
  try {
    if (!fetched.has(receipt.txid)) fetched.set(receipt.txid, transaction(receipt.txid))
    tx = await fetched.get(receipt.txid)
  } catch (e) {
    return { ...row, status: 'unchecked', reason: `transaction not fetched: ${errorText(e)}` }
  }
  try {
    const { opened, result, rows, amount, paid, poolError, claim } = await inspect(receipt, tx)
    Object.assign(row, {
      merchant: result.merchant?.label ?? opened.address, memo: opened.memo, payee: result.memo?.payee,
      zatoshi: opened.zatoshi, amount_taz: zec(opened.zatoshi),
      tusd: amount, amount_tusd: amount === undefined ? '' : formatUnits(amount, 6),
    })
    if (poolError) return { ...row, status: 'unchecked', reason: poolError }
    const failed = rows.filter((r) => !r.ok && !r.na)
    if (failed.length && failed.every((r) => r.unavailable)) return { ...row, status: 'unchecked', reason: failed.map((r) => r.detail).join('; ') }
    if (failed.length) return { ...row, status: 'rejected', reason: failed.map((r) => `${r.label}: ${r.detail}`).join('; ') }
    if (paid) return { ...row, status: 'reimbursed', reason: '', bas_record: paid }
    if (claim?.state === 'paid') return { ...row, status: 'reimbursed', reason: 'paid through the backstop' }
    return { ...row, status: 'valid', reason: '' }
  } catch (e) {
    return { ...row, status: 'rejected', reason: errorText(e) }
  }
}

const STATUS = { valid: 'Valid', reimbursed: 'Valid, already reimbursed', duplicate: 'Duplicate', rejected: 'Rejected', unchecked: 'Not checked' }

function clearBatch() {
  batchRun++
  $('batchSummary').textContent = ''
  $('batchList').replaceChildren()
  $('batchCsv').hidden = true
  $('batchCsv').removeAttribute('href')
  setControlDisabled('batchCheck', false)
}

/** A payment makes the statuses above it out of date, so the old CSV is withdrawn until the next check. */
function batchOutdated(unconfirmed = false) {
  if ($('batchCsv').hidden && !(busyCount ? busySaved.get('batchCheck') : $('batchCheck').disabled)) return
  clearBatch() // Also invalidate any check still running when the payment went through.
  const why = unconfirmed ? 'A payout was sent but could not be confirmed.' : 'A receipt was reimbursed after this check.'
  $('batchSummary').textContent = `${why} Press Check all again for current totals and a CSV.`
}

async function checkBatch() {
  clearBatch()
  const run = batchRun
  const say = (text) => { $('batchSummary').textContent = text }
  const entries = splitReceipts($('batch').value)
  if (!entries.length) return say('Paste one receipt per line first.')
  if (entries.length > BATCH_LIMIT) return say(`Too many receipts: ${entries.length}. Check at most ${BATCH_LIMIT} at a time.`)
  setControlDisabled('batchCheck', true)
  const fetched = new Map()
  const checked = []
  for (const entry of entries) {
    say(`Checking ${checked.length + 1} of ${entries.length}…`)
    checked.push(await batchRow(entry, fetched))
    if (run !== batchRun) return // the paste changed while we were checking it
  }
  const rows = markDuplicates(checked)
  const t = totals(rows)
  const tusd = (v) => (deployment ? ` (${formatUnits(v, 6)} tUSD)` : '')
  say(`Valid total: ${zec(t.zatoshi)} TAZ${tusd(t.tusd)} from ${t.valid + t.reimbursed} receipt(s).` +
    (deployment ? ` Still to reimburse: ${formatUnits(t.dueTusd, 6)} tUSD (${t.valid}). Already reimbursed: ${t.reimbursed}.` : '') +
    ` Not counted: ${t.duplicate} duplicate, ${t.rejected} rejected, ${t.unchecked} not checked.`)
  $('batchList').replaceChildren(...rows.map((r) => el('li', { className: r.status },
    el('b', { textContent: `Line ${r.line}: ${STATUS[r.status]}` }),
    el('span', { textContent: [r.amount_taz && `${r.amount_taz} TAZ`, r.merchant && (r.merchant.length > 60 ? short(r.merchant) : r.merchant), r.reason].filter(Boolean).join(' · ') }),
    ...(r.status === 'valid' || r.status === 'reimbursed' ? [el('button', { className: 'ghost small', textContent: 'Open above', onclick: guarded(() => {
      $('receipt').value = r.text
      openReceipt()
      $('receipt').scrollIntoView({ behavior: 'smooth', block: 'start' })
    }) })] : []))))
  $('batchCsv').href = `data:text/csv;charset=utf-8,${encodeURIComponent('\uFEFF' + toCsv(rows))}`
  $('batchCsv').hidden = false
  setControlDisabled('batchCheck', false)
}

/** The whole flow on the published example, step by step, with each result checked before it is shown. */
const tour = (example) => withBusy(() => tourRun(example))
async function tourRun(example) {
  const list = $('steps')
  const step = (text) => list.append(el('li', { textContent: text }))
  const label = $('tour').textContent
  $('tour').textContent = 'Replaying the testnet payment…'
  delete list.dataset.done
  list.replaceChildren()
  try {
    $('txid').value = example.txid
    await makeReceipts(async () => example.ufvk)
    if ($('receiptOut')?.value !== example.receipt) throw new Error($('receipts').textContent || 'no receipt was derived')
    step('Contributor: the throwaway viewing key that paid was turned into a receipt for one output, just now, in this browser.')

    $('receipt').value = example.receipt
    await openReceipt()
    if (!current) throw new Error('the payment could not be fetched just now (see step 2); wait a minute and replay. That says nothing about the payment itself.')
    if (!current.result.ok) throw new Error('a treasurer check failed; see the list under step 2')
    const { opened, result, paid, raw, receipt, rows, facts } = current
    const second = rows.filter((r) => ['node', 'header', 'work', 'depth', 'output', 'onchain'].includes(r.id))
    if (second.some((r) => !r.ok && !r.unavailable)) throw new Error('the chain check failed; see the list under step 2')
    step(`Treasurer: that receipt opens ${zec(opened.zatoshi)} TAZ to ${result.merchant.label}; the memo names this pool and the payee.`)

    step(facts.saved ? `Zcash: the full node could not be asked just now. This browser checked the page's own copy of block ${facts.height} instead: its proof of work, its hash against lightwalletd, and that the output the receipt opens is in it.`
      : second.every((r) => r.ok)
      ? `Zcash: a full node run by someone else has this payment in block ${facts.height}, ${facts.confirmations} blocks deep. This browser checked that block's proof of work itself, and that the output the receipt opens is in it.`
      : 'Zcash: the second source could not be asked just now (rate limit or network), so this run is not cross-checked.')

    const unavailable = rows.some((r) => r.unavailable) || Boolean(current.poolError)
    if (!deployment) step('BNB Chain: no pool is deployed for this page, so there is nothing to compare.')
    else if (paid && $('recordMatch')?.textContent.startsWith('yes')) {
      step(`BNB Chain: ${place()} already reimbursed this output once, and the BNB Attestation Service record matches the receipt.`)
      step(`Second claim, simulated from the treasurer address (nothing sent): ${await trySecondClaim(current)}`)
    } else if (paid) step('BNB Chain: this output was already reimbursed, but the BNB Attestation Service record could not be matched against the receipt just now (the BNB Chain RPC did not answer in full). Wait a minute and replay.')
    else if (current.claim?.state === 'paid') step('BNB Chain: this output was already paid through the backstop.')
    // Not $('pay').disabled: the tour itself holds that button off until it finishes.
    else if (rows.every((r) => r.ok)) step('BNB Chain: not reimbursed yet; the Reimburse button under step 2 is live.')
    else if (unavailable) step('BNB Chain: whether this output was reimbursed could not be checked just now, because a server did not answer. That is not a failed check of the payment; wait a minute and replay.')
    else throw new Error('the BNB Chain record could not be checked; see step 2')

    if (deployment && facts.height) {
      // One busy public server must not hide the steps that did work.
      const seen = await contractCheck(current).catch(() => undefined)
      if (!seen) step('BNB Chain, on its own: the contract could not be asked just now (network or rate limit); try step 3 in a minute.')
      else step(`BNB Chain, on its own: the backstop contract ${deployment.backstop ? '' : '(not deployed yet, so its bytecode was lent to a BSC testnet node for this one read) '}was handed the Zcash block and checked its proof of work, opened that one shielded output and read ${zec(seen.zatoshi)} TAZ for ${short(seen.payee)}. ${deployment.backstop ? 'An open claim can be paid after the objection period if the treasurer does not object.' : 'This read-only check cannot pay a claim. Try the practice copy to open one.'}`)
    }

    const ock = receipt.ock.slice(0, -1) + (receipt.ock.endsWith('0') ? '1' : '0')
    let rejected = false
    try { core({ op: 'open', tx: raw, pool: receipt.pool, index: receipt.index, ock }) } catch { rejected = true }
    if (!rejected) throw new Error('a changed key still opened the output')
    step('Privacy check: with one character of the key changed, nothing opens.')
  } catch (e) {
    list.append(el('li', { className: 'bad', textContent: `Stopped: ${errorText(e)}` }))
  } finally {
    $('tour').textContent = label
    list.dataset.done = '1'
  }
}

/** Links a visitor can follow without trusting this page. */
function showEvidence(example) {
  const link = (href, textContent) => el('a', { href, textContent, target: '_blank', rel: 'noopener' })
  const items = [link(`https://testnet.zecblock.com/tx/${example.txid}`, 'Zcash testnet payment')]
  if (deployment && !deployment.local) {
    if (deployment.reimbursement) items.push(link(`https://testnet.bscscan.com/tx/${deployment.reimbursement.tx}`, 'reimbursement on BSC testnet'))
    items.push(link(`https://testnet.bscscan.com/address/${deployment.pool}`, 'pool contract'))
    if (deployment.backstop) items.push(link(`https://testnet.bscscan.com/address/${deployment.backstop.address}`, 'backstop contract'))
  }
  $('evidence').replaceChildren('Check it elsewhere: ', ...items.flatMap((a, i) => (i ? [' · ', a] : [a])))
}

/** After a failed payment, ask the chain where this output stands before the button may be pressed again. */
async function refreshPayState(item, failure) {
  if (current !== item) return 'stale'
  const terminalPool = errorName(failure) === 'AlreadyClaimed'
  const terminalBackstop = /backstop already paid/.test(errorText(failure))
  const settle = (text) => { item.held = true; $('pay').textContent = text; $('pay').disabled = true; return 'paid' }
  try {
    const key = await claimKey(item.receipt)
    const [uid, claim] = await Promise.all([read('claimed', [key]), backstopClaim(key)])
    if (current !== item) return 'stale'
    item.claim = claim
    if (BigInt(uid) > 0n || terminalPool) { if (BigInt(uid) > 0n) item.paid = uid; return settle('Already reimbursed') }
    if (claim.state === 'paid' || terminalBackstop) return settle('Already paid through the backstop')
    $('pay').disabled = !item.rows.every((r) => r.ok)
    if (item.amount !== undefined) {
      $('pay').textContent = `Reimburse ${formatUnits(item.amount, 6)} tUSD${claim.state === 'objected' ? ' (claim objected)' : ''}`
    }
    return 'open'
  } catch {
    if (current !== item) return 'stale'
    if (terminalPool) return settle('Already reimbursed')
    if (terminalBackstop) return settle('Already paid through the backstop')
    item.held = true
    $('pay').disabled = true
    return 'unknown'
  }
}

async function reimburse() {
  const out = $('payResult')
  const item = current
  const { receipt, opened, result, amount } = item
  const pressedFor = $('receipt').value.trim()
  $('pay').disabled = true
  const id = encodeReceipt(receipt), target = deployment
  paying.set(id, target)
  let sent, unsure = false, off // the label Reimburse keeps when this end leaves it off
  try {
    out.replaceChildren(el('p', { textContent: 'Sending…' }))
    const wallet = await treasurerSigner()
    const pub = publicClient()
    const key = await claimKey(receipt)
    // The pool does not know the backstop, so the page looks there once more right before paying.
    if ((await backstopClaim(key)).state === 'paid') throw new Error('the backstop already paid this output')
    const args = [key, result.memo.payee, amount, await commitment(receipt, opened)]
    // Simulate first, so a second claim is refused with a reason and costs nothing.
    const call = { address: deployment.pool, abi: poolAbi, functionName: 'reimburse', args, account: wallet.account }
    await pub.simulateContract(call)
    if (!deployment.local) await requireGas(pub, wallet.account.address, () => pub.estimateContractGas(call))
    // Connecting a wallet takes a while; nothing is sent for a receipt that is no longer on screen.
    if (current !== item) throw new Error('the receipt changed, so nothing was sent')
    const hash = sent = await wallet.writeContract({ address: deployment.pool, abi: poolAbi, functionName: 'reimburse', args })
    const rec = await pub.waitForTransactionReceipt({ hash })
    if (rec.status !== 'success') { sent = undefined; throw new Error('the transaction reverted') }
    // Mined and successful: it is paid, even if the two reads for the details below get no answer.
    const [attestation, balance] = await Promise.all([
      read('claimed', [key]),
      pub.readContract({ address: deployment.token, abi: tokenAbi, functionName: 'balanceOf', args: [result.memo.payee] }),
    ].map((asked) => asked.catch(() => undefined)))
    item.paid = attestation ?? hash
    off = 'Already reimbursed'
    const unread = 'could not be read just now; open the receipt again to see it'
    const still = current === item
    if (still) $('pay').textContent = 'Already reimbursed'
    batchOutdated()
    out.replaceChildren(
      el('p', { className: 'good', textContent: still ? 'Reimbursed once.' : `Reimbursed once: the receipt that was on screen when you pressed Reimburse (txid ${short(receipt.txid)}).` }),
      el('dl', {},
        el('dt', { textContent: deployment.local ? `Transaction (${place()})` : 'Transaction' }), el('dd', {}, explorer('tx', hash)),
        el('dt', { textContent: 'BNB Attestation Service record' }), el('dd', { textContent: attestation ?? unread }),
        el('dt', { textContent: 'Payee balance' }), el('dd', { textContent: balance === undefined ? unread : `${formatUnits(balance, 6)} tUSD (valueless demo token)` }),
      ), ...(still ? secondClaim() : []))
    await Promise.all([showLedger(), showBackstop()])
  } catch (e) {
    // The button stays off after a send: opening the receipt again asks the pool first.
    if (sent) { unsure = item.held = true; off = 'Reimburse'; batchOutdated(true); return out.replaceChildren(...about(pressedFor), ...unconfirmed(sent, e)) }
    out.replaceChildren(...about(pressedFor), el('p', { className: 'bad', textContent: `Refused: ${errorText(e)}` }))
    if (errorName(e) === 'AlreadyClaimed') off = 'Already reimbursed'
    else if (/backstop already paid/.test(errorText(e))) off = 'Already paid through the backstop'
    const state = await refreshPayState(item, e)
    if (current === item && state === 'paid') {
      out.append(el('p', { className: 'fine', textContent: 'This output has already been paid, so Reimburse stays off. Open the receipt again to see the record.' }))
    } else if (current === item && state === 'unknown') {
      out.append(el('p', { className: 'fine', textContent: 'The current state could not be re-read from the BNB Chain RPC just now, so Reimburse stays off. Wait a minute and open the receipt again before retrying.' }))
    }
  } finally {
    paying.delete(id)
    if (off) ended.set(id, { deployment: target, text: off })
    // The same receipt was reopened meanwhile: its button was held off, so say now where the payment stands.
    if (current && current !== item && encodeReceipt(current.receipt) === id) {
      // Mined: it is paid, whether or not the chain can be read just now.
      if (item.paid) {
        current.paid = item.paid
        $('pay').textContent = 'Already reimbursed'
        $('pay').disabled = true
      } else if (unsure || (await refreshPayState(current, new Error(''))) === 'unknown') {
        current.held = true
        // Sent but unconfirmed, or unreadable, stays off: opening the receipt again asks the pool first.
        $('pay').textContent = 'Reimburse'
      }
    }
  }
}

/** The parts of the page that depend on which BNB side it talks to. Runs again when the practice copy starts. */
function showDeployment() {
  $('mode').textContent = !deployment ? 'BNB pool not deployed here: receipts can be opened and checked, not paid.'
    : deployment.practice ? 'BNB side: PRACTICE COPY of BSC testnet inside this tab (nothing is sent to the public chain; reloading forgets it). Zcash side: public testnet. Try Reimburse in step 2, or a claim without the treasurer in step 3.'
    : deployment.local ? 'BNB side: LOCAL FORK of BSC testnet (not the public chain). Zcash side: public testnet.'
    : 'BNB side: BSC testnet. Zcash side: public testnet.'
  $('poolAddr').textContent = deployment?.pool ?? 'not deployed'
  $('rate').textContent = deployment
    ? `Fixed demo rate: ${formatUnits(BigInt(deployment.tokensPerZec), 6)} tUSD per ZEC. Pool cap: ${formatUnits(BigInt(deployment.maxPerClaim), 6)} tUSD per claim, so at most ${formatUnits(BigInt(deployment.maxPerClaim) * 100_000_000n / BigInt(deployment.tokensPerZec), 8)} TAZ per payment can be reimbursed.`
    : 'No pool is deployed for this page, so there is no rate or cap to show.'
  $('practiceBox').hidden = !deployment || Boolean(deployment.local && !deployment.practice)
  if (deployment?.practice) {
    $('practice').textContent = 'Start over with a fresh copy'
    $('practiceAbout').textContent = 'You are on the practice copy and act as whoever a button needs, treasurer included. The example payment can end three ways: reimbursed (step 2), claimed without the treasurer, or refused by the treasurer (step 3). Start over to try another.'
  }
  if (deployment) {
    $('backstop').hidden = false
    $('contractCheck').onclick = runContractCheck
    $('backstopLent').hidden = !!deployment.backstop
    if (deployment.practice) $('checkWhere').textContent = 'The contract runs in this tab, so no server sees the receipt.'
  }
  if (deployment?.backstop) {
    $('trust').textContent = 'The treasurer opens the disclosed output in this browser before paying. If they never answer, a BNB Chain contract checks the Zcash payment itself (step 3).'
    $('backstopWait').textContent = span(deployment.backstop.objectionPeriod)
    $('openClaim').onclick = openClaim
    $('backstopPay').onclick = payClaim
    $('objectSend').onclick = objectClaim
  }
}

/** Swaps the public testnet for a private copy where the example payment is still unpaid and the visitor may press every button. */
const startPractice = () => withBusy(startPracticeRun)
async function startPracticeRun() {
  const say = (text) => { $('practiceStatus').textContent = text }
  try {
    say('Starting a private chain in this tab and creating the contracts on it…')
    // Loaded on demand: most visitors never need the EVM. Kept out of bundle.js by scripts/build.mjs.
    const [{ openPractice }, setup] = await Promise.all([import('./practice.bundle.js'), json('practice.json')])
    const copy = await openPractice(setup, config.rpc)
    practice = copy.chain
    deployment = copy.deployment
    current = undefined
    clearBatch()
    for (const id of ['steps', 'payResult', 'backstopResult', 'backstopState']) $(id).replaceChildren()
    for (const id of ['backstopOpen', 'backstopPay', 'backstopObject']) $(id).hidden = true
    showDeployment()
    memoPreview()
    if (example) {
      showEvidence(example)
      $('receipt').value = example.receipt
    }
    say('')
    await showLedger()
    await openReceipt()
    $('receipt').scrollIntoView({ behavior: 'smooth', block: 'start' })
  } catch (e) {
    say(`Could not start: ${errorText(e)}`)
  }
}

/** Opens the receipt of a …#r= link, once no replay is using the box. */
function openLinked() {
  const linked = location.hash.match(/#r=(.+)$/)?.[1]
  if (!linked) return
  if (busyCount) return setTimeout(openLinked, 200)
  $('receipt').value = linked
  openReceipt()
}

async function main() {
  config = await json('config.json').catch(() => null)
  if (!config?.merchants?.[0]?.address) throw new Error('Could not load the merchant list from config.json. Reload the page to try again.')
  deployment = (await json('deployment.local.json')) || (await testnetDeployment())
  try {
    core = await loadCore('tearoff.wasm')
  } catch {
    throw new Error('Could not load the receipt checker (tearoff.wasm). Reload the page in a browser with WebAssembly support.')
  }
  showDeployment()
  $('merchant').textContent = config.merchants[0]?.address ?? ''
  $('merchantName').textContent = config.merchants[0]?.label ?? ''
  $('payee').oninput = memoPreview
  $('amount').oninput = memoPreview
  $('noir').onclick = payWithNoir
  $('noirPayee').onclick = payeeFromNoir
  $('tear').onclick = tearOff
  $('tearNoir').onclick = tearOffWithNoir
  $('txid').oninput = $('ufvk').oninput = dropReceipts
  $('open').onclick = openReceipt
  $('receipt').oninput = dropReceipt
  $('batchCheck').onclick = checkBatch
  $('batch').oninput = clearBatch
  $('pay').onclick = reimburse
  $('practice').onclick = startPractice
  $('flip').onclick = () => {
    const v = unlinked($('receipt').value)
    // Only a whole receipt has a key to change. With trailing junk in the box, flipping the junk would
    // leave the key untouched and the demonstration would prove nothing; openReceipt says what is wrong.
    try { decodeReceipt(v) } catch { return openReceipt() }
    $('receipt').value = v.slice(0, -1) + (v.endsWith('0') ? '1' : '0')
    openReceipt()
  }
  example = await json('example.json').catch(() => null)
  if (!example?.txid || !example.ufvk || !example.receipt) {
    example = null
    $('mode').textContent += ' The example is unavailable. Paste your own receipt in step 2 or reload to retry.'
  } else {
    $('hero').hidden = $('batchExample').hidden = $('exampleKey').hidden = false
    $('batchExample').onclick = () => {
      const r = example.receipt
      $('batch').value = [r, r, r.slice(0, -1) + (r.endsWith('0') ? '1' : '0')].join('\n')
      checkBatch()
    }
    $('example').onclick = () => {
      $('receipt').value = example.receipt
      $('checks').scrollIntoView({ behavior: 'smooth', block: 'center' })
      openReceipt()
    }
    $('tour').onclick = () => tour(example)
    $('exampleKey').onclick = () => {
      dropReceipts()
      $('txid').value = example.txid
      $('ufvk').value = example.ufvk
    }
    showEvidence(example)
  }
  showLedger()
  memoPreview()
  openLinked()
  // A second link pasted into the same tab changes only the part after #, which does not reload the page.
  window.addEventListener('hashchange', openLinked)
  $('workflow').inert = false
  document.body.dataset.ready = '1'
}

main().catch((e) => { $('mode').textContent = `Could not start: ${e.message}` })
