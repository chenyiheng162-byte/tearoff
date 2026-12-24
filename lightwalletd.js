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
    return body.subarray(5, 5 + len)
  }
  const trailer = new TextDecoder().decode(body.subarray(5))
  throw new Error(trailer.match(/grpc-message:\s*(.*)/)?.[1] || 'lightwalletd returned no message')
}

async function unary(base, method, message) {
  const frame = new Uint8Array(5 + message.length)
  new DataView(frame.buffer).setUint32(1, message.length)
  frame.set(message, 5)
  const res = await fetch(base + SERVICE + method, {
    method: 'POST',
    headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1' },
    body: frame,
  })
  if (!res.ok) throw new Error(`lightwalletd HTTP ${res.status}`)
  if (res.headers.get('grpc-status') > '0') throw new Error(decodeURIComponent(res.headers.get('grpc-message') || 'gRPC error'))
  return firstMessage(new Uint8Array(await res.arrayBuffer()))
}

export const hexToBytes = (h) => Uint8Array.from(h.match(/../g) || [], (x) => parseInt(x, 16))
export const bytesToHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

/** txid is the usual display form (byte-reversed on the wire). */
export async function getTransaction(base, txid) {
  if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error('a txid is 64 hex characters')
  const hash = hexToBytes(txid).reverse()
  // TxFilter { bytes hash = 3; }
  const reply = fields(await unary(base, 'GetTransaction', new Uint8Array([0x1a, 32, ...hash])))
  if (!reply[1]) throw new Error('transaction not found')
  const height = reply[2] ?? 0n
  // 0 = in the mempool, 2^64-1 = seen on a fork only.
  return { raw: bytesToHex(reply[1]), height: height === 0xffffffffffffffffn ? 0 : Number(height) }
}

export async function latestHeight(base) {
  // ChainSpec {} -> BlockID { uint64 height = 1; }
  return Number(fields(await unary(base, 'GetLatestBlock', new Uint8Array()))[1] ?? 0n)
}
