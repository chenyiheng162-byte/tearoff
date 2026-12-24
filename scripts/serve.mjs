// Tiny static server for the web/ folder, bound to loopback only.
// The address is localhost, not 127.0.0.1: the Noir Wallet extension is injected on https pages and localhost.
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join, normalize, extname } from 'node:path'
import { ROOT } from './chain.mjs'

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm' }

export function serve(port) {
  const base = join(ROOT, 'web')
  const server = createServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname))
    const file = join(base, path === '/' ? 'index.html' : path)
    try {
      if (!file.startsWith(base + '/')) throw new Error('outside root')
      const body = await readFile(file)
      res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' }).end(body)
    } catch {
      res.writeHead(404).end('not found')
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve({ url: `http://localhost:${port}/`, stop: () => server.close() }))
  })
}
