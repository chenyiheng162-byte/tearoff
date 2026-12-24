// Drives the testnet wallet worker in headless Chrome. Seeds and wallet storage stay
// outside the repository, under ~/.config/bnb-tracks-1224/tearoff (never printed).
import { createServer } from 'node:http'
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import puppeteer from 'puppeteer-core'
import { ROOT } from '../chain.mjs'

export const HOME = process.env.TEAROFF_WALLETS || join(homedir(), '.config/bnb-tracks-1224/tearoff')
export const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const LIGHTWALLETD = 'https://zcash-testnet.chainsafe.dev'

export function seed(name) {
  mkdirSync(HOME, { recursive: true, mode: 0o700 })
  chmodSync(HOME, 0o700)
  const file = join(HOME, `${name}.seed`)
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 })
  return readFileSync(file, 'utf8').trim()
}

export async function openSession(port = 4199) {
  const bundle = await build({
    entryPoints: [join(ROOT, 'scripts/testnet/worker.js')], bundle: true, format: 'esm', write: false,
  })
  const files = {
    '/': ['text/html', '<!doctype html><title>tearoff testnet wallet</title>'],
    '/worker.js': ['text/javascript', bundle.outputFiles[0].contents],
    '/rt.wasm': ['application/wasm', readFileSync(join(ROOT, 'node_modules/@onekeyfe/zcash-runtime/onekey_zcash_runtime_bg.wasm'))],
    '/keys.wasm': ['application/wasm', readFileSync(join(ROOT, 'node_modules/@bytezhang/webzjs-keys/webzjs_keys_bg.wasm'))],
  }
  const server = createServer((req, res) => {
    const f = files[req.url]
    if (!f) return res.writeHead(404).end()
    res.writeHead(200, {
      'content-type': f[0],
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
    }).end(f[1])
  })
  await new Promise((r) => server.listen(port, '127.0.0.1', r))
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: true, userDataDir: join(HOME, 'chrome-profile'),
    args: ['--mute-audio', '--disable-gpu'], protocolTimeout: 900_000,
  })
  const page = await browser.newPage()
  page.on('console', (m) => console.error('[wallet]', m.text().slice(0, 300)))
  await page.goto(`http://127.0.0.1:${port}/`)
  await page.evaluate(() => {
    const w = new Worker('worker.js', { type: 'module' })
    const pending = new Map()
    let n = 0
    w.onmessage = ({ data }) => pending.get(data.id)(data)
    w.onerror = (e) => console.log('worker error', e.message)
    window.call = (op, args) => new Promise((r) => { pending.set(++n, r); w.postMessage({ id: n, op, args }) })
  })
  return {
    async call(op, args = {}) {
      const r = await page.evaluate((o, a) => window.call(o, a), op, { lightwalletd: LIGHTWALLETD, ...args })
      if (r.error) throw new Error(`${op}: ${r.error}`)
      return r.ok
    },
    async close() { await browser.close(); server.close() },
  }
}
