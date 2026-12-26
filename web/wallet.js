// The browser wallet side of a payment: get on BSC testnet, and be sure the account can pay for gas
// before the wallet window opens. Both used to fail late, with a raw wallet error, for a first-time visitor.
import { createWalletClient, custom, formatEther } from 'viem'

export const FAUCET = 'https://www.bnbchain.org/en/testnet-faucet'

const codeOf = (e) => {
  for (let x = e; x; x = x.cause) if (typeof x.code === 'number') return x.code
  return undefined
}
const said = (e) => `${e?.shortMessage ?? ''} ${e?.message ?? ''}`
const declined = (e) => codeOf(e) === 4001 || /user (rejected|denied)/i.test(said(e))
/** A wallet that has never heard of the chain answers 4902, or on some builds -32603 with this text. */
const unknownChain = (e) => codeOf(e) === 4902 || /unrecogni[sz]ed chain|try adding the chain|chain.*(not (been )?added|not configured)/i.test(said(e))

/** Switches the wallet to `chain`; a wallet that does not have the chain yet is asked to add it, then switched. */
export async function ensureChain(wallet, chain) {
  const where = chain.name
  try {
    await wallet.switchChain({ id: chain.id })
  } catch (e) {
    if (declined(e)) throw new Error(`The wallet was not switched to ${where}. Switch it to ${where} (chain id ${chain.id}) and press the button again.`)
    if (!unknownChain(e)) throw e
    try {
      await wallet.addChain({ chain })
      await wallet.switchChain({ id: chain.id }).catch((e2) => { if (!declined(e2) && !unknownChain(e2)) throw e2 })
    } catch (e3) {
      if (declined(e3)) throw new Error(`${where} was not added to the wallet. Add it (chain id ${chain.id}) and press the button again.`)
      throw e3
    }
  }
  if ((await wallet.getChainId()) !== chain.id) throw new Error(`The wallet is not on ${where}. Switch it to ${where} (chain id ${chain.id}) and press the button again.`)
}

/**
 * Asks the wallet for an account on `chain`. Returns a wallet client that is already on that chain.
 * `allow` throws for an account that may not act here, before the wallet is asked to add or switch anything.
 */
export async function connect(provider, chain, allow) {
  let accounts
  try {
    accounts = await provider.request({ method: 'eth_requestAccounts' })
  } catch (e) {
    if (declined(e)) throw new Error('The wallet connection was declined. Press the button again and allow this page to see an account.')
    throw e
  }
  if (!accounts?.length) throw new Error('The wallet has no account to use. Unlock it, pick an account and press the button again.')
  allow?.(accounts[0])
  const wallet = createWalletClient({ chain, transport: custom(provider), account: accounts[0] })
  await ensureChain(wallet, chain)
  return wallet
}

/** Refuses, before any signature window opens, when the account cannot pay the gas. */
export async function requireGas(pub, address, estimate, symbol = 'tBNB') {
  let have, need
  try {
    const [balance, gas, price] = await Promise.all([pub.getBalance({ address }), estimate(), pub.getGasPrice()])
    have = balance
    need = gas * price
  } catch {
    return // could not look: leave the question to the wallet rather than block a good account
  }
  if (have < need) {
    throw new Error(`This account (${address.slice(0, 8)}…${address.slice(-6)}) holds ${formatEther(have)} ${symbol} on BSC testnet and needs about ${formatEther(need)} ${symbol} for gas, so nothing was sent and nothing was signed. Get free test coins at ${FAUCET}, or switch to an account that has some, then press the button again.`)
  }
}
