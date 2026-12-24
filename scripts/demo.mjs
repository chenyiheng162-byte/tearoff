// One command: fork BSC testnet locally, deploy the pool, serve the page.
import { writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT, startFork, deploy, deployBackstop } from './chain.mjs'
import { receiverPoints } from './pallas.mjs'
import { serve } from './serve.mjs'

export async function startDemo({ rpcPort = 8545, webPort = 4173 } = {}) {
  const { demoTreasurer, merchants } = JSON.parse(readFileSync(join(ROOT, 'web/config.json'), 'utf8'))
  const fork = await startFork(rpcPort)
  try {
    const d = await deploy({ rpc: fork.rpc, account: demoTreasurer, local: true })
    d.backstop = await deployBackstop({ rpc: fork.rpc, account: demoTreasurer, deployment: d, receivers: merchants.map((m) => receiverPoints(m.receiver)), objectionPeriod: 7 * 86400 })
    const file = join(ROOT, 'web/deployment.local.json')
    writeFileSync(file, JSON.stringify({ ...d, local: true, rpc: fork.rpc }, null, 2) + '\n')
    const web = await serve(webPort)
    return { deployment: d, url: web.url, rpc: fork.rpc, stop: () => { web.stop(); fork.stop(); rmSync(file, { force: true }) } }
  } catch (e) {
    fork.stop()
    throw e
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const demo = await startDemo()
  console.log(`pool ${demo.deployment.pool} on a local BSC testnet fork\nopen ${demo.url}   (Ctrl-C to stop)`)
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { demo.stop(); process.exit(0) })
}
