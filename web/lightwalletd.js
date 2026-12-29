// Minimal gRPC-web client for the two lightwalletd calls Tearoff needs.
// Schema: https://github.com/zcash/lightwallet-protocol (service.proto).
const SERVICE = '/cash.z.wallet.sdk.rpc.CompactTxStreamer/'

export function varint(bytes, pos) {
  let value = 0n
  for (let shift = 0n; ; shift += 7n) {
    const b = bytes[pos++]
    value |= BigInt(b & 0x7f) << shift
    if (!(b & 0x80)) return [value, pos]
  }
}

/** Returns {fieldNumber: value} for varint and length-delimited fields. */
export function fields(bytes) {
  const out = {}
  for (let pos = 0; pos < bytes.length; ) {
    let tag, v
    ;[tag, pos] = varint(bytes, pos)
    const wire = Number(tag & 7n)
    ;[v, pos] = varint(bytes, pos)
    if (wire === 0) out[Number(tag >> 3n)] = v
    else if (wire === 2) {
      out[Number(tag >> 3n)] = bytes.subarray(pos, pos + Number(v))
      pos += Number(v)
    } else throw new Error('unexpected protobuf wire type')
  }
  return out
}

/** First data frame of a gRPC-web response body. */
export function firstMessage(body) {
  if (body.length >= 5 && body[0] === 0) {
    const len = new DataView(body.buffer, body.byteOffset + 1, 4).getUint32(0)
    if (body.length < 5 + len) throw new Error('lightwalletd (the Zcash server that serves transactions) sent an incomplete reply. Wait a minute and try again.')
    return body.subarray(5, 5 + len)
  }
  const trailer = new TextDecoder().decode(body.subarray(5))
  throw new Error(trailer.match(/grpc-message:\s*(.*)/)?.[1] || 'lightwalletd returned no message')
}

async function unary(base, method, message) {
  const frame = new Uint8Array(5 + message.length)
  new DataView(frame.buffer).setUint32(1, message.length)
  frame.set(message, 5)
  const unreachable = (e) => new Error(`lightwalletd (the Zcash server that serves transactions) could not be reached (${e.message}). Check your connection, wait a minute and try again.`)
  let res, body
  try {
    res = await fetch(base + SERVICE + method, {
      method: 'POST',
      headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1' },
      body: frame,
      signal: AbortSignal.timeout(30_000), // a server that never answers must not leave the page waiting for good
    })
  } catch (e) {
    throw unreachable(e)
  }
  if (!res.ok) throw new Error(`lightwalletd (the Zcash server that serves transactions) answered HTTP ${res.status}. Wait a minute and try again.`)
  if (res.headers.get('grpc-status') > '0') throw new Error(`lightwalletd: ${decodeURIComponent(res.headers.get('grpc-message') || 'gRPC error')}`)
  try {
    body = new Uint8Array(await res.arrayBuffer())
  } catch (e) {
    throw unreachable(e)
  }
  return firstMessage(body)
}

export const hexToBytes = (h) => Uint8Array.from(h.match(/../g) || [], (x) => parseInt(x, 16))
export const bytesToHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

/** txid is the usual display form (byte-reversed on the wire). */
export async function getTransaction(base, txid) {
  if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error('a txid is 64 hex characters')
  const hash = hexToBytes(txid).reverse()
  // TxFilter { bytes hash = 3; }
  const reply = fields(await unary(base, 'GetTransaction', new Uint8Array([0x1a, 32, ...hash])))
  if (!reply[1]) throw new Error('lightwalletd does not have this transaction yet. A block takes about 75 seconds; wait a minute and try again.')
  const height = reply[2] ?? 0n
  // 0 = in the mempool, 2^64-1 = seen on a fork only.
  return { raw: bytesToHex(reply[1]), height: height === 0xffffffffffffffffn ? 0 : Number(height) }
}

export async function latestHeight(base) {
  // ChainSpec {} -> BlockID { uint64 height = 1; }
  return Number(fields(await unary(base, 'GetLatestBlock', new Uint8Array()))[1] ?? 0n)
}

/** Like fields(), but keeps every occurrence of a repeated field: [[number, value], …]. */
function entries(bytes) {
  const out = []
  for (let pos = 0; pos < bytes.length; ) {
    let tag, v
    ;[tag, pos] = varint(bytes, pos)
    const wire = Number(tag & 7n)
    ;[v, pos] = varint(bytes, pos)
    if (wire === 0) out.push([Number(tag >> 3n), v])
    else if (wire === 2) {
      out.push([Number(tag >> 3n), bytes.subarray(pos, pos + Number(v))])
      pos += Number(v)
    } else throw new Error('unexpected protobuf wire type')
  }
  return out
}
const all = (list, n) => list.filter(([k]) => k === n).map(([, v]) => v)

/**
 * CompactBlock { height = 2; hash = 3; vtx = 7 }, CompactTx { txid = 2; actions = 6; ironwoodActions = 9 },
 * CompactOrchardAction { cmx = 2; ephemeralKey = 3 }. Hashes come out in display order.
 */
export function parseCompactBlock(bytes) {
  const block = entries(bytes)
  const actions = (tx, n) => all(tx, n).map((a) => {
    const f = fields(a)
    return { cmx: bytesToHex(f[2]), epk: bytesToHex(f[3]) }
  })
  return {
    height: Number(all(block, 2)[0] ?? 0n),
    hash: bytesToHex(Uint8Array.from(all(block, 3)[0]).reverse()),
    txs: all(block, 7).map((t) => {
      const tx = entries(t)
      return { txid: bytesToHex(Uint8Array.from(all(tx, 2)[0]).reverse()), orchard: actions(tx, 6), ironwood: actions(tx, 9) }
    }),
  }
}

export async function getCompactBlock(base, height) {
  // BlockID { uint64 height = 1; }
  const id = [0x08]
  for (let n = height; ; n = Math.floor(n / 128)) {
    id.push(n < 128 ? n : (n % 128) | 0x80)
    if (n < 128) break
  }
  const block = parseCompactBlock(await unary(base, 'GetBlock', new Uint8Array(id)))
  if (block.height !== height) throw new Error(`lightwalletd returned block ${block.height}, not ${height}`)
  return block
}
