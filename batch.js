// Several receipts at once: splitting a paste, marking repeats and writing the CSV. Pure functions.
export const BATCH_LIMIT = 50

/** One entry per non-blank line, and one per receipt when a line holds several. Nothing is dropped silently. */
export function splitReceipts(text) {
  return String(text).split(/\r\n|\r|\n/).flatMap((raw, i) => {
    const line = raw.trim()
    if (!line) return []
    const parts = line.split(/(?=tearoff1\.)/).filter((p) => p.startsWith('tearoff1.'))
    return (parts.length ? parts : [line]).map((p) => ({ line: i + 1, text: p.trim() }))
  })
}

/** A receipt counts once. Only receipts that passed can be the original: a broken copy never hides a good one. */
export function markDuplicates(rows) {
  const seen = new Map()
  return rows.map((r) => {
    if (r.status !== 'valid' && r.status !== 'reimbursed') return r
    const output = `${r.txid}.${r.pool}.${r.index}`
    if (!seen.has(output)) {
      seen.set(output, r.line)
      return r
    }
    return { ...r, status: 'duplicate', reason: `same payment as line ${seen.get(output)}` }
  })
}

/** Totals of the receipts that passed, repeats left out. BigInt base units; tusd only where a pool gave one. */
export function totals(rows) {
  const t = { valid: 0, reimbursed: 0, duplicate: 0, rejected: 0, unchecked: 0, zatoshi: 0n, tusd: 0n, dueTusd: 0n }
  for (const r of rows) {
    t[r.status]++
    if (r.status !== 'valid' && r.status !== 'reimbursed') continue
    t.zatoshi += BigInt(r.zatoshi)
    t.tusd += r.tusd ?? 0n
    if (r.status === 'valid') t.dueTusd += r.tusd ?? 0n
  }
  return t
}

/** The counted_ columns are empty for rows left out of the total, so summing one gives the page's total. */
export const CSV_COLUMNS = ['line', 'status', 'reason', 'merchant', 'memo', 'payee', 'amount_taz', 'amount_tusd', 'counted_taz', 'counted_tusd', 'txid', 'shielded_pool', 'output_index', 'bas_record']

const counted = (r) => (r.status === 'valid' || r.status === 'reimbursed'
  ? { ...r, counted_taz: r.amount_taz, counted_tusd: r.amount_tusd } : r)

/** Spreadsheets run a cell that starts like a formula, so such a cell is prefixed with an apostrophe. */
export function csvCell(value) {
  const s = String(value ?? '')
  return `"${(/^[=+\-@\t\r\n]/.test(s) ? `'${s}` : s).replaceAll('"', '""')}"`
}

export const toCsv = (rows) => [CSV_COLUMNS, ...rows.map(counted).map((r) => CSV_COLUMNS.map((c) => r[c]))]
  .map((cells) => cells.map(csvCell).join(',') + '\r\n').join('')
