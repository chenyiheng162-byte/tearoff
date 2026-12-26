// Is the disclosed output really on chain? A second look that does not take one server's word.
//
// Source A: a lightwalletd (the server that also gave us the transaction bytes): compact block.
// Source B: a full node run by someone else, over JSON-RPC: the block's txid list and raw header.
// This file re-hashes the header and the txid Merkle tree itself (no trust in either for the maths),
// checks the block's proof of work, then ties the opened output to the commitment listed in that block.
//
// What it does NOT do: check that this is the chain with the most work, or the zero-knowledge proofs in
// the block. Zcash testnet allows very easy blocks, so its proof of work costs far less to fake than mainnet's.
import { validSolution } from './equihash.js'
import { bytesToHex, hexToBytes } from './lightwalletd.js'

const sha256d = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', await crypto.subtle.digest('SHA-256', bytes)))
const display = (bytes) => bytesToHex(Uint8Array.from(bytes).reverse())
const internal = (hex) => hexToBytes(hex).reverse()

/** Block hash (display order) of a full raw header, Equihash solution included. */
export const headerHash = async (header) => display(await sha256d(hexToBytes(header)))

export function headerFields(header) {
  const b = hexToBytes(header)
  if (b.length < 140) throw new Error('block header too short')
  const u32 = (at) => new DataView(b.buffer).getUint32(at, true)
  return { prevHash: display(b.slice(4, 36)), merkleRoot: display(b.slice(36, 68)), time: u32(100), bits: u32(104) }
}

/** Bitcoin-style txid Merkle root; txids and result in display order. */
export async function merkleRoot(txids) {
  if (!txids.length) throw new Error('a block has at least one transaction')
  let level = txids.map(internal)
  while (level.length > 1) {
    const next = []
    for (let i = 0; i < level.length; i += 2) {
      next.push(await sha256d(Uint8Array.from([...level[i], ...(level[i + 1] ?? level[i])])))
    }
    level = next
  }
  return display(level[0])
}

/** Easiest target Zcash testnet allows (powLimit 2^251 - 1 in its chain parameters). */
const POW_LIMIT = (1n << 251n) - 1n

/** True if the block hash is within the target its own header declares, and that target is an allowed one. */
export function meetsTarget(hash, bits) {
  if (bits & 0x800000) return false
  const target = BigInt(bits & 0x7fffff) << BigInt(8 * ((bits >>> 24) - 3))
  return target <= POW_LIMIT && BigInt(`0x${hash}`) <= target
}

/** One JSON-RPC call to the full node. The public gateway allows only a few calls a minute. */
export async function rpc(url, method, params) {
  let res
  try {
    res = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
  } catch (e) {
    throw new Error(`the Zcash full node (the second source) could not be reached (${e.message}). It allows only about 5 calls a minute; wait a minute, or try another network connection.`)
  }
  if (res.status === 429) throw new Error('the Zcash full node (the second source) is rate limited (about 5 calls a minute); wait a minute and try again')
  if (!res.ok) throw new Error(`the Zcash full node (the second source) answered HTTP ${res.status}; wait a minute and try again`)
  const reply = await res.json()
  if (reply.error) throw new Error(`the Zcash full node (the second source): ${reply.error.message}`)
  return reply.result
}

/** The full node's view of one block: two calls. */
export async function nodeBlock(url, height) {
  const block = await rpc(url, 'getblock', [String(height), 1])
  const header = await rpc(url, 'getblockheader', [block.hash, false])
  return { hash: block.hash, confirmations: block.confirmations, txids: block.tx, header }
}

/**
 * Compares both views. `compact` is from getCompactBlock, `node` from nodeBlock (or null with
 * `nodeError`). `node.saved` marks a copy kept with the page, with the reason the node was not used. `opens(raw)` says whether the one-output key still opens the output in `raw`.
 * Rows: {id, ok, label, detail, unavailable?}.
 */
export async function crossCheck({ txid, raw, pool, index, height, compact, node, nodeError, opens, minConfirmations = 1 }) {
  const facts = { height }
  const rows = []
  const row = (id, ok, label, detail, extra) => rows.push({ id, ok, label, detail, ...extra })

  if (!node) {
    row('node', false, 'Second source: a full node of another operator', `not cross-checked: ${nodeError}`, { unavailable: true })
  } else {
    const same = node.hash === compact.hash && node.txids.includes(txid)
    facts.blockHash = node.hash
    facts.confirmations = node.confirmations
    if (node.saved) facts.saved = true
    row('node', same, node.saved ? "Block taken from this page's own copy" : 'Second source: a full node of another operator',
      node.saved && same ? `the full node did not answer (${node.saved}); this copy of block ${height} has the hash lightwalletd reports and is checked again below`
        : same ? `it has this txid in block ${height}, same block hash as lightwalletd` : `disagrees with lightwalletd: node block ${node.hash}, lightwalletd block ${compact.hash}`)

    const fields = headerFields(node.header)
    const hashed = (await headerHash(node.header)) === compact.hash
    const rooted = (await merkleRoot(node.txids)) === fields.merkleRoot
    facts.time = fields.time
    facts.merkleRoot = fields.merkleRoot
    row('header', hashed && rooted && node.txids.includes(txid), 'Block header re-hashed in this browser',
      !hashed ? 'the header does not hash to the block hash' : !rooted ? 'the txid list does not match the header Merkle root'
        : `header gives the block hash, its Merkle root covers this txid (${node.txids.length} in the block)`)

    const target = meetsTarget(await headerHash(node.header), fields.bits)
    const solved = validSolution(hexToBytes(node.header))
    row('work', target && solved, 'Proof of work checked in this browser',
      !solved ? 'the Equihash solution is not valid for this header' : !target ? 'the hash misses the header target, or the target is easier than testnet allows'
        : 'valid Equihash (200, 9) solution, hash within the header target')

    row('depth', node.confirmations >= minConfirmations, node.saved ? 'Depth, by lightwalletd alone' : 'Depth on the full node',
      `${node.confirmations} confirmation(s), ${minConfirmations} required. A difference of one from the lightwalletd count above is only the two servers seeing the newest block at slightly different moments.`)
  }

  const action = compact.txs.find((t) => t.txid === txid)?.[pool]?.[index]
  let bound = false, why = 'the block does not list this output'
  if (action) {
    facts.cmx = action.cmx
    facts.epk = action.epk
    const at = raw.indexOf(action.cmx)
    if (at < 0 || at % 2 || raw.indexOf(action.cmx, at + 1) >= 0 || !raw.includes(action.epk)) {
      why = 'the commitment listed in the block is not in the transaction bytes'
    } else {
      // The key must open the output with this commitment, and stop opening it if one bit changes.
      const flipped = raw.slice(0, at) + (parseInt(raw.slice(at, at + 2), 16) ^ 1).toString(16).padStart(2, '0') + raw.slice(at + 2)
      bound = opens(raw) && !opens(flipped)
      why = bound ? `commitment ${action.cmx.slice(0, 16)}… listed at output ${index}; the key stops opening if one bit of it changes`
        : 'the key is not tied to the commitment listed in the block'
    }
  }
  row('output', bound, 'The disclosed output is the one in that block', why)

  return { rows, facts, ok: rows.every((r) => r.ok) }
}
