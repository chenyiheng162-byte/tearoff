// Writes contracts/sinsemilla-s.bin: the 1024 Sinsemilla S points (x then y, 32 bytes each, big endian).
// The verifier's constructor checks the keccak256 printed here.
import { writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { keccak256, toHex } from 'viem'
import { sinsemillaS } from './pallas.mjs'

const hex = Array.from({ length: 1024 }, (_, i) => sinsemillaS(i)).map(({ x, y }) => toHex(x, { size: 32 }).slice(2) + toHex(y, { size: 32 }).slice(2)).join('')
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), '../contracts/sinsemilla-s.bin'), Buffer.from(hex, 'hex'))
console.log(keccak256(`0x${hex}`))
