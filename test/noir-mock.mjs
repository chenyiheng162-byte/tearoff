// A stand-in for the Noir Wallet extension, injected into the page by tests and the video.
// It is NOT the extension: it answers the @noir-wallet/sdk calls with the values given here.
export const noirMock = ({ ufvk, payee, txid, shielded = 'utest1mock' }) => {
  window.noirCalls = []
  window.noirSent = []
  let connected = null
  const answers = {
    zcash_getAccounts: () => connected,
    zcash_requestAccounts: () => (connected = { transparent: '', shielded }),
    zcash_sendTransaction: (params) => { window.noirSent.push(params); return txid },
    zcash_exportViewingKey: () => ufvk,
    eth_requestAccounts: () => [payee],
  }
  const request = async ({ method, params }) => {
    window.noirCalls.push(method)
    if (!answers[method]) throw new Error(`mock: ${method} not supported`)
    return answers[method](params)
  }
  window.noirwallet = { isNoirWallet: true, zcash: { request, on() {} }, ethereum: { request } }
}
