// Runs in a dedicated worker (the wallet storage needs OPFS). TESTNET ONLY.
// Wallet, sync and proving: @onekeyfe/zcash-runtime (librustzcash in WASM).
// Keys: @bytezhang/webzjs-keys. Signing happens outside, in core/ (official `pczt` Signer role),
// because the published WASM signers did not accept the current testnet consensus branch.
import * as rt from '@onekeyfe/zcash-runtime'
import initRt from '@onekeyfe/zcash-runtime'
import initKeys, * as keys from '@bytezhang/webzjs-keys'

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const unhex = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16))
let ready, ctx

async function setup({ lightwalletd }) {
  await initRt({ module_or_path: 'rt.wasm' })
  await initKeys({ module_or_path: 'keys.wasm' })
  rt.setLightwalletdUrl(lightwalletd)
  await rt.init()
}

const ops = {
  async open({ seed, birthday }) {
    const bytes = unhex(seed)
    const ufvk = new keys.UnifiedSpendingKey('test', bytes, 0).to_unified_full_viewing_key().encode('test')
    await rt.openWallet('test', 'payer.db')
    if (rt.accountByUfvk(ufvk) === 'null') {
      await rt.importAccountUfvk('payer', ufvk, birthday, hex(new keys.SeedFingerprint(bytes).to_bytes()), 0)
    }
    ctx = { ufvk, uuid: JSON.parse(rt.accountByUfvk(ufvk)).uuid }
    return { ufvk, uuid: ctx.uuid, versions: rt.dependencyVersions() }
  },
  async sync() {
    await rt.syncPrepare()
    for (;;) {
      await rt.syncTip()
      const step = JSON.parse(await rt.syncStep(500, 2, null, JSON.stringify([ctx.ufvk])))
      if (step.done) break
    }
    return { balance: rt.accountBalance(ctx.uuid, 1, 1, false), history: rt.transactionHistory(ctx.uuid, 10, 0) }
  },
  /** Builds an unsigned, unproven PCZT. The seed stays out of this step. */
  async create({ to, zatoshi, memo }) {
    const made = rt.pcztCreate(ctx.uuid, to, BigInt(zatoshi), memo, 1, 1, 'ironwood', false, false, 'ironwood')
    // The runtime answers with JSON; the transaction is in one of these fields.
    const parsed = made.startsWith('{') ? JSON.parse(made) : made
    const text = typeof parsed === 'string' ? parsed : parsed.pczt || parsed.pcztHex || parsed.pczt_hex
    const bytes = /^[0-9a-f]+$/i.test(text) ? unhex(text) : Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
    return { pczt: hex(bytes) }
  },
  /** Proves a signed PCZT and broadcasts it through lightwalletd. */
  async finish({ pczt }) {
    const started = Date.now()
    const proven = rt.pcztProve(unhex(pczt))
    const result = JSON.parse(await rt.pcztSubmit(ctx.uuid, proven))
    return { ...result, proveSeconds: Math.round((Date.now() - started) / 1000) }
  },
}

self.onmessage = async ({ data: { id, op, args } }) => {
  try {
    ready ??= setup(args)
    await ready
    self.postMessage({ id, ok: await ops[op](args) })
  } catch (e) {
    self.postMessage({ id, error: String(e?.message || e) + " " + JSON.stringify(e, Object.getOwnPropertyNames(e || {}).filter((k) => k !== "stack")) })
  }
}
