// Verifies a Zcash block's Equihash solution (n = 200, k = 9), so a made-up header costs real work.
// Rules: Zcash protocol specification, "Equihash". The hash is BLAKE2b from @noble/hashes.
import { blake2b } from '@noble/hashes/blake2b'

const N = 200, K = 9, LEAVES = 1 << K, BITS = N / (K + 1), LEAF = N / 8
const HEADER = 140, PREFIX = [0xfd, 0x40, 0x05], SOLUTION = 1344

const personalization = new Uint8Array(16)
personalization.set(new TextEncoder().encode('ZcashPoW'))
new DataView(personalization.buffer).setUint32(8, N, true)
new DataView(personalization.buffer).setUint32(12, K, true)

/** Splits bytes into big-endian numbers of `bits` bits each. */
function unpack(bytes, bits) {
  const out = []
  let acc = 0, have = 0
  for (const b of bytes) {
    acc = (acc << 8) | b
    have += 8
    if (have >= bits) {
      have -= bits
      out.push(acc >>> have)
      acc &= (1 << have) - 1
    }
  }
  return out
}

/** `header` is the full raw header as bytes: 140 bytes, the solution length, the solution. */
export function validSolution(header) {
  if (header.length !== HEADER + PREFIX.length + SOLUTION || PREFIX.some((b, i) => header[HEADER + i] !== b)) return false
  const indices = unpack(header.subarray(HEADER + PREFIX.length), BITS + 1)
  if (new Set(indices).size !== LEAVES) return false

  const input = new Uint8Array(HEADER + 4)
  input.set(header.subarray(0, HEADER))
  let level = indices.map((index) => {
    new DataView(input.buffer).setUint32(HEADER, index >>> 1, true)
    const hash = blake2b(input, { dkLen: 2 * LEAF, personalization })
    return { first: index, xor: unpack(hash.subarray((index & 1) * LEAF, (index & 1) * LEAF + LEAF), BITS) }
  })
  for (let round = 0; round < K; round++) {
    const next = []
    for (let i = 0; i < level.length; i += 2) {
      const [a, b] = [level[i], level[i + 1]]
      if (a.first >= b.first || a.xor[round] !== b.xor[round]) return false
      next.push({ first: a.first, xor: a.xor.map((x, j) => x ^ b.xor[j]) })
    }
    level = next
  }
  return level[0].xor.every((x) => x === 0)
}
