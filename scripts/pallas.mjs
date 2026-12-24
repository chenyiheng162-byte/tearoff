// The little Pallas arithmetic needed to DEPLOY the on-chain verifier: the Sinsemilla S points and a
// merchant address as curve points. The contract checks both itself (the table by its hash, the merchant
// points against every payment), so a mistake here can only make it refuse, not accept.
// Hash to curve: Zcash protocol specification, "Group Hash into Pallas and Vesta".
import { blake2b } from '@noble/hashes/blake2b'

const P = 0x40000000000000000000000000000000224698fc094cf91b992d30ed00000001n
const A = 0x18354a2eb0ea8c9c49be2d7258370742b74134581a27a59f92bb4b0b657a014bn // iso-Pallas: y^2 = x^3 + A x + 1265
const B = 1265n
const Z = P - 13n
const ISO = [
  0x0e38e38e38e38e38e38e38e38e38e38e4081775473d8375b775f6034aaaaaaabn,
  0x3509afd51872d88e267c7ffa51cf412a0f93b82ee4b994958cf863b02814fb76n,
  0x17329b9ec525375398c7d7ac3d98fd13380af066cfeb6d690eb64faef37ea4f7n,
  0x1c71c71c71c71c71c71c71c71c71c71c8102eea8e7b06eb6eebec06955555580n,
  0x1d572e7ddc099cff5a607fcce0494a799c434ac1c96b6980c47f2ab668bcd71fn,
  0x325669becaecd5d11d13bf2a7f22b105b4abf9fb9a1fc81c2aa3af1eae5b6604n,
  0x1a12f684bda12f684bda12f684bda12f7642b01ad461bad25ad985b5e38e38e4n,
  0x1a84d7ea8c396c47133e3ffd28e7a09507c9dc17725cca4ac67c31d8140a7dbbn,
  0x3fb98ff0d2ddcadd303216cce1db9ff11765e924f745937802e2be87d225b234n,
  0x025ed097b425ed097b425ed097b425ed0ac03e8e134eb3e493e53ab371c71c4fn,
  0x0c02c5bcca0e6b7f0790bfb3506defb65941a3a4a97aa1b35a28279b1d1b42aen,
  0x17033d3c60c68173573b3d7f7d681310d976bbfabbc5661d4d90ab820b12320an,
  0x40000000000000000000000000000000224698fc094cf91b992d30ecfffffde5n,
]

const mod = (x) => ((x % P) + P) % P
function pow(x, e) {
  let r = 1n
  for (x = mod(x); e; e >>= 1n) {
    if (e & 1n) r = (r * x) % P
    x = (x * x) % P
  }
  return r
}
const inv = (x) => pow(x, P - 2n)

const Q = (P - 1n) >> 32n
const ROOT = pow(5n, Q) // 5 is a non-square in this field
/** Tonelli-Shanks; null when `n` is not a square. */
function sqrt(n) {
  n = mod(n)
  if (n === 0n) return 0n
  let m = 32, c = ROOT, t = pow(n, Q), r = pow(n, (Q + 1n) / 2n)
  while (t !== 1n) {
    let i = 0
    for (let u = t; u !== 1n; u = (u * u) % P) if (++i === m) return null
    let b = c
    for (let j = 0; j < m - i - 1; j++) b = (b * b) % P
    m = i
    c = (b * b) % P
    t = (t * c) % P
    r = (r * b) % P
  }
  return r
}

const fromBE = (bytes) => bytes.reduce((n, b) => (n << 8n) | BigInt(b), 0n)
const fromLE = (bytes) => fromBE(Uint8Array.from(bytes).reverse())

function hashToField(domain, message) {
  const dst = new TextEncoder().encode(`${domain}-pallas_XMD:BLAKE2b_SSWU_RO_`)
  const tail = [...dst, dst.length]
  const h = (...parts) => blake2b(Uint8Array.from(parts.flatMap((p) => [...p])), { dkLen: 64 })
  const b0 = h(new Uint8Array(128), message, [0, 128, 0], tail)
  const b1 = h(b0, [1], tail)
  const b2 = h(b0.map((x, i) => x ^ b1[i]), [2], tail)
  return [mod(fromBE(b1)), mod(fromBE(b2))]
}

/** Simplified SWU onto the isogenous curve. */
function mapToCurve(u) {
  const zu2 = mod(Z * u * u)
  const t = mod(zu2 * zu2 + zu2)
  const x1 = t === 0n ? mod(B * inv(Z * A)) : mod(-B * inv(A) * (1n + inv(t)))
  let x = x1
  let y = sqrt(x1 ** 3n + A * x1 + B)
  if (y === null) {
    x = mod(zu2 * x1)
    y = sqrt(x ** 3n + A * x + B)
  }
  return { x, y: (y & 1n) === (u & 1n) ? y : P - y }
}

function add(p, q, a) {
  const l = p.x === q.x ? mod((3n * p.x * p.x + a) * inv(2n * p.y)) : mod((q.y - p.y) * inv(mod(q.x - p.x)))
  const x = mod(l * l - p.x - q.x)
  return { x, y: mod(l * (p.x - x) - p.y) }
}

export function hashToCurve(domain, message) {
  const [u0, u1] = hashToField(domain, message)
  const { x, y } = add(mapToCurve(u0), mapToCurve(u1), A)
  const poly = (...c) => c.reduce((n, k) => mod(n * x + k), 0n)
  return {
    x: mod(poly(ISO[0], ISO[1], ISO[2], ISO[3]) * inv(poly(1n, ISO[4], ISO[5]))),
    y: mod(y * poly(ISO[6], ISO[7], ISO[8], ISO[9]) * inv(poly(1n, ISO[10], ISO[11], ISO[12]))),
  }
}

/** Sinsemilla's S point number `i`. */
export const sinsemillaS = (i) => hashToCurve('z.cash:SinsemillaS', Uint8Array.of(i & 255, i >> 8, 0, 0))

function decode(bytes) {
  const n = fromLE(bytes)
  const x = n & ((1n << 255n) - 1n)
  const y = sqrt(x ** 3n + 5n)
  if (x >= P || y === null) throw new Error('not a Pallas point')
  return { x, y: (y & 1n) === n >> 255n ? y : P - y }
}

/** A raw 43-byte Orchard receiver (hex) in the form the contract stores. */
export function receiverPoints(hex) {
  if (!/^[0-9a-f]{86}$/.test(hex)) throw new Error('a raw receiver is 43 bytes of hex')
  const bytes = Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16))
  const pk = decode(bytes.slice(11))
  const g = hashToCurve('z.cash:Orchard-gd', bytes.slice(0, 11))
  return { d: `0x${hex.slice(0, 22)}`, pkX: pk.x, pkY: pk.y, gX: g.x, gY: g.y }
}
