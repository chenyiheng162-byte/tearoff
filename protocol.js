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
  const whole = String(text).trim()
  const m = /^tearoff1\.([0-9a-f]{64})\.(ironwood|orchard)\.(\d{1,4})\.([0-9a-f]{64})$/.exec(whole)
  if (!m) {
    // A receipt is lower-case hex. Say so, instead of leaving the reader to guess which character is wrong.
    if (/^tearoff1\./i.test(whole) && /[A-Z]/.test(whole)) {
      throw new Error('not a Tearoff receipt: receipts are lower-case, and this one has upper-case letters. Paste it exactly as it was issued, without changing the case.')
    }
    throw new Error('not a Tearoff receipt: paste the whole receipt on its own, with nothing before or after it')
  }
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
    { id: 'memo', ok: Boolean(memo && memo.chainId === CHAIN_ID && deployment.pool && same(memo.pool, deployment.pool)),
      na: Boolean(memo && !deployment.pool),
      label: 'Memo names this pool and a BNB Chain payee',
      detail: memo ? (deployment.pool ? `payee ${memo.payee}` : `payee ${memo.payee}; no pool is deployed here to compare with ${memo.pool}`) : 'no Tearoff memo' },
  ]
  return { rows, memo, merchant, confirmations, ok: rows.every((r) => r.ok) }
}

const hex = (bytes) => '0x' + Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join('')
const sha256 = async (parts) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('|'))))

/**
 * One claim per Zcash output, in any browser and for any treasurer: the key depends only on the
 * receipt. It includes the one-output key, so a BNB Chain observer cannot compute it from the chain.
 */
export const claimKey = ({ txid, pool, index, ock }) => sha256(['tearoff-claim', ock, txid, pool, index])

/** What the BAS record says about the Zcash side without publishing it. Salted by the one-output key. */
export const commitment = ({ txid, pool, index, ock }, { zatoshi, receiver }) =>
  sha256(['tearoff-commit', ock, txid, pool, index, zatoshi, receiver])

/** tUSD base units for a ZEC amount at the pool's fixed rate. */
export const quote = (zatoshi, tokensPerZec) => (BigInt(zatoshi) * BigInt(tokensPerZec)) / 100_000_000n
