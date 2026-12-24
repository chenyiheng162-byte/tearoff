// Throwaway TESTNET wallet used to make the real shielded payment.
//   node scripts/testnet/wallet.mjs address
//   node scripts/testnet/wallet.mjs sync
//   node scripts/testnet/wallet.mjs send <unified-address> <zatoshi> <memo>
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../chain.mjs'
import { openSession, seed, HOME } from './session.mjs'

const [cmd = 'sync', to, zatoshi, memo] = process.argv.slice(2)
const cli = (request) => {
  const reply = JSON.parse(execFileSync(join(ROOT, 'core/target/release/tearoff-core'), { input: JSON.stringify(request) }))
  if (reply.error) throw new Error(reply.error)
  return reply.ok
}

seed('payer')
const birthdayFile = join(HOME, 'birthday')
if (!existsSync(birthdayFile)) {
  const status = await (await fetch('https://faucet.testnet.valargroup.dev/api/status')).json()
  writeFileSync(birthdayFile, String(status.chainHeight - 20), { mode: 0o600 })
}
const s = await openSession()
try {
  const info = await s.call('open', { seed: seed('payer'), birthday: Number(readFileSync(birthdayFile, 'utf8')) })
  // The viewing key goes to a private file, never to the console.
  writeFileSync(join(HOME, 'payer.ufvk'), info.ufvk, { mode: 0o600 })
  if (cmd === 'address') {
    console.log('payer', cli({ op: 'address', ufvk: info.ufvk }).address)
  } else {
    console.log(await s.call('sync'))
  }
  if (cmd === 'send') {
    const { pczt } = await s.call('create', { to, zatoshi, memo })
    const signed = cli({ op: 'sign', pczt, seed: seed('payer') })
    console.log(await s.call('finish', { pczt: signed.pczt }))
  }
} finally {
  await s.close()
}
