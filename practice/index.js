// Sets up the practice pool in this tab: the same creation transactions as the public deployment, from the same
// address, so the pool gets the address that the real Zcash payment names in its memo. Built into web/practice.bundle.js.
import { PracticeChain } from './chain.js'

/** One request to a public BSC testnet node, tried twice. */
function publicRpc(url) {
  let id = 0
  return async (method, params) => {
    let last
    for (let i = 0; i < 2; i++) {
      try {
        const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })
        const { result, error } = await res.json()
        if (error || result === undefined) throw new Error(error?.message ?? `HTTP ${res.status}`)
        return result
      } catch (e) { last = e }
    }
    throw new Error(`the public BSC testnet node did not answer (${last.message})`)
  }
}

/** `setup` is web/practice.json, written by scripts/practice.mjs from the contracts in this repository. */
export async function openPractice(setup, rpc) {
  const chain = await PracticeChain.open(typeof rpc === 'string' ? publicRpc(rpc) : rpc)
  const { deployment, transactions } = setup
  for (const address of [deployment.token, deployment.pool]) await chain.empty(address)
  await chain.request({ method: 'anvil_setNonce', params: [deployment.treasurer, '0x0'] })
  for (const { label, to, data } of transactions) {
    const receipt = await chain.request({ method: 'eth_getTransactionReceipt', params: [await chain.send({ from: deployment.treasurer, to, data })] })
    if (receipt.status !== '0x1') throw new Error(`practice setup failed at: ${label}`)
  }
  return { chain, deployment: { ...deployment, local: true, practice: true } }
}
