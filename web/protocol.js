// The Tearoff rules, as pure functions shared by the page and the tests.
export const POOLS = ['ironwood', 'orchard']
export const CHAIN_ID = 97

/** What the payer writes into the shielded memo: binds the payment to one pool and one payee. */
export const memoFor = (pool, payee) => `tearoff1:${CHAIN_ID}:${pool}:${payee}`

export function parseMemo(memo) {
  const m = /^tearoff1:(\d+):(0x[0-9a-fA-F]{40}):(0x[0-9a-fA-F]{40})$/.exec(memo)
  return m && { chainId: Number(m[1]), pool: m[2], payee: m[3] }
}

/** The receipt handed to the treasurer: one transaction, one output, one key. */
export const encodeReceipt = ({ txid, pool, index, ock }) => `tearoff1.${txid}.${pool}.${index}.${ock}`

export function decodeReceipt(text) {
  const m = /tearoff1\.([0-9a-f]{64})\.(ironwood|orchard)\.(\d{1,4})\.([0-9a-f]{64})/.exec(String(text).trim())
  if (!m) throw new Error('not a Tearoff receipt')
  return { txid: m[1], pool: m[2], index: Number(m[3]), ock: m[4] }
}

/** Everything the treasurer checks before paying. Each row is {id, ok, label, detail}. */
export function checks({ receipt, opened, height, tip, deployment, merchants, minConfirmations = 1 }) {
  const memo = parseMemo(opened.memo)
  const merchant = merchants.find((m) => m.receiver === opened.receiver)
  const confirmations = height > 0 ? Math.max(0, tip - height + 1) : 0
  const same = (a, b) => a.toLowerCase() === b.toLowerCase()
  const rows = [
    { id: 'txid', ok: opened.txid === receipt.txid, label: 'Transaction bytes match the txid',
      detail: 'txid recomputed locally from the downloaded bytes' },
    { id: 'mined', ok: confirmations >= minConfirmations, label: 'Mined on Zcash testnet',
      detail: height > 0 ? `block ${height}, ${confirmations} confirmation(s), as reported by lightwalletd` : 'not mined yet' },
    { id: 'merchant', ok: Boolean(merchant), label: 'Paid a listed merchant',
      detail: merchant ? merchant.label : 'receiver is not on the list' },
    { id: 'memo', ok: Boolean(memo && memo.chainId === CHAIN_ID && same(memo.pool, deployment.pool)),
      label: 'Memo names this pool and a BNB Chain payee',
      detail: memo ? `payee ${memo.payee}` : 'no Tearoff memo' },
  ]
  return { rows, memo, merchant, confirmations, ok: rows.every((r) => r.ok) }
}

/** HMAC over the output position, so a BNB Chain observer cannot find the Zcash transaction. */
export async function claimKey(secret, { txid, pool, index }) {
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${txid}:${pool}:${index}`))
  return '0x' + Array.from(new Uint8Array(mac), (x) => x.toString(16).padStart(2, '0')).join('')
}
