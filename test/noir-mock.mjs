// A stand-in for the Noir Wallet extension, injected into the page by tests and the video.
// It is NOT the extension: it answers the @noir-wallet/sdk calls with the values given here.
export const noirMock = ({ ufvk, payee, shielded = 'utest1mock' }) => {
  window.noirCalls = []
  const answers = {
    zcash_requestAccounts: () => ({ transparent: '', shielded }),
    zcash_exportViewingKey: () => ufvk,
    eth_requestAccounts: () => [payee],
  }
  const request = async ({ method }) => {
    window.noirCalls.push(method)
    if (!answers[method]) throw new Error(`mock: ${method} not supported`)
    return answers[method]()
  }
  window.noirwallet = { isNoirWallet: true, zcash: { request, on() {} }, ethereum: { request } }
}
