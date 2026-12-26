// A first-time visitor's wallet: it knows Ethereum mainnet only, answers 4902 for any other chain,
// holds no coins and no tokens, and can decline anything. Self-contained: it is also injected into pages.
export function emptyWallet(opt = {}) {
  const log = []
  const known = new Set(opt.chains ?? ['0x1'])
  let chain = opt.chain ?? '0x1'
  let accounts = opt.accounts ?? ['0x1111111111111111111111111111111111111111']
  let authorized = false
  const listeners = {}
  const err = (code, message) => Object.assign(new Error(message), { code })
  const declines = new Set(opt.reject ?? [])
  const eth = {
    isMetaMask: true,
    on: (e, f) => { (listeners[e] ??= []).push(f) },
    removeListener: (e, f) => { listeners[e] = (listeners[e] ?? []).filter((x) => x !== f) },
    async request({ method, params }) {
      log.push(method)
      if (declines.has(method)) throw err(4001, 'User rejected the request.')
      switch (method) {
        case 'eth_chainId': return chain
        case 'net_version': return String(parseInt(chain, 16))
        case 'eth_accounts': return authorized ? accounts : []
        case 'eth_requestAccounts': authorized = true; return accounts
        case 'wallet_switchEthereumChain': {
          const id = params[0].chainId.toLowerCase()
          if (!known.has(id)) throw err(4902, `Unrecognized chain ID "${id}". Try adding the chain using wallet_addEthereumChain first.`)
          chain = id; (listeners.chainChanged ?? []).forEach((f) => f(id)); return null
        }
        case 'wallet_addEthereumChain': known.add(params[0].chainId.toLowerCase()); return null
        case 'eth_getBalance': return '0x0'
        // What a real wallet does with an empty account: the window opens, the visitor signs, the node refuses.
        case 'eth_sendTransaction': log.push('SIGN-WINDOW'); throw err(-32000, 'insufficient funds for gas * price + value')
        case 'personal_sign': case 'eth_signTypedData_v4': log.push('SIGN-WINDOW'); throw err(4001, 'User rejected the request.')
        default: throw err(4200, `unsupported method ${method}`)
      }
    },
  }
  const control = {
    setChain: (c) => { chain = c; known.add(c); (listeners.chainChanged ?? []).forEach((f) => f(c)) },
    setAccounts: (a) => { accounts = a; (listeners.accountsChanged ?? []).forEach((f) => f(a)) },
  }
  if (typeof window !== 'undefined' && opt.install !== false) {
    window.__walletLog = log
    window.__wallet = control
    window.ethereum = eth
  }
  return { eth, log, ...control }
}
