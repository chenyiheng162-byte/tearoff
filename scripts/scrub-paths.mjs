// Panic messages carry the builder's absolute paths. Overwrite those prefixes with a neutral
// string of the same length, so the module's layout does not change.
import { readFileSync, writeFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'

const file = process.argv[2]
const wasm = readFileSync(file)
for (const prefix of new Set([process.cwd(), realpathSync(process.cwd()), homedir()])) {
  const from = Buffer.from(prefix)
  const to = Buffer.from('/build'.padEnd(from.length, '_'))
  for (let at = wasm.indexOf(from); at >= 0; at = wasm.indexOf(from, at + to.length)) to.copy(wasm, at)
}
writeFileSync(file, wasm)
