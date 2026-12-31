// The Reimburse button must belong to the receipt in the box. Headless Chrome, no network: lightwalletd, the
// Zcash full node and BNB Chain are answered from fixtures, and the pool says nothing has been paid.
//   npm run test:stale     (set CHROME outside macOS)
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import puppeteer from 'puppeteer-core'
import { toFunctionSelector } from 'viem'
import { serve } from '../scripts/serve.mjs'
import { CHROME } from '../scripts/testnet/session.mjs'

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url)))
const fx = read('../fixtures/payment.json')
const saved = read('../fixtures/onchain.json')
const config = read('../web/config.json')

const varint = (n) => { const out = []; for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128); return [...out, n] }
const frame = (message) => { const b = Buffer.alloc(5 + message.length); b.writeUInt32BE(message.length, 1); Buffer.from(message).copy(b, 5); return b }
const raw = Buffer.from(fx.raw, 'hex')
const lightwalletd = {
  GetTransaction: Buffer.from([0x0a, ...varint(raw.length), ...raw, 0x10, ...varint(fx.height)]),
  GetLatestBlock: Buffer.from([0x08, ...varint(fx.height + 20)]),
  GetBlock: Buffer.from(saved.compactBlock, 'hex'),
}

const RECORD_COUNT = toFunctionSelector('recordCount()')

let browser, web
before(async () => {
  web = await serve(4191)
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--mute-audio', ...(process.env.CI ? ['--no-sandbox'] : [])] })
})
after(async () => { await browser?.close(); web?.stop() })

/** A page whose Zcash transaction fetches can be held back and released by the test. */
async function open({ backstop, holdLedger } = {}) {
  const page = await (await browser.createBrowserContext()).newPage()
  page.held = []
  page.errors = []
  page.on('pageerror', (e) => page.errors.push(e.message))
  await page.setRequestInterception(true)
  page.on('request', (req) => {
    const url = req.url()
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
    // The public testnet has no backstop contract yet; a test can pretend it does.
    if (backstop && url.startsWith(web.url) && url.endsWith('/deployment.testnet.json')) {
      return void req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...read('../web/deployment.testnet.json'), backstop }) })
    }
    if (page.noPracticeFile && url.endsWith('/practice.json')) return void req.respond({ status: 404, body: '' })
    if (url.startsWith(web.url)) return void req.continue()
    if (req.method() === 'OPTIONS') return void req.respond({ status: 204, headers })
    if (url.startsWith(config.lightwalletd)) {
      const method = url.split('/').at(-1)
      const answer = () => req.respond({ status: 200, headers, contentType: 'application/grpc-web+proto', body: frame(lightwalletd[method]) })
      return void (page.hold && method === 'GetTransaction' ? page.held.push(answer) : answer())
    }
    const json = (body) => req.respond({ status: 200, headers, contentType: 'application/json', body: JSON.stringify(body) })
    if (url.startsWith(config.fullNode)) {
      const { method } = JSON.parse(req.postData())
      const { hash, confirmations, txids, header } = saved.node
      return void json({ result: method === 'getblock' ? { hash, confirmations, tx: txids } : header })
    }
    if ([config.rpc, ...config.rpcFallbacks].some((u) => url.startsWith(u))) {
      const { id, method, params } = JSON.parse(req.postData())
      // The ledger's first question, asked once on load, kept waiting; the test answers it later with a failure.
      if (holdLedger && !page.ledger && method === 'eth_call' && params[0].data.startsWith(RECORD_COUNT)) {
        page.ledger = () => json({ jsonrpc: '2.0', id, error: { code: -32000, message: 'the node is down' } })
        return
      }
      if (page.noReceipt && method === 'eth_getTransactionReceipt') return void json({ jsonrpc: '2.0', id, error: { code: -32000, message: 'the node is down' } })
      if (page.mined && method === 'eth_getTransactionReceipt') {
        if (!page.keepReads) page.failReads = true // the transaction is in; every contract read from here on gets no answer
        return void json({ jsonrpc: '2.0', id, result: { status: '0x1', blockNumber: '0x0', transactionHash: `0x${'ab'.repeat(32)}`, logs: [] } })
      }
      if (page.failReads && method === 'eth_call') return void json({ jsonrpc: '2.0', id, error: { code: -32000, message: 'the node is down' } })
      const answer = () => json({ jsonrpc: '2.0', id, result: method === 'eth_chainId' ? '0x61' : `0x${'0'.repeat(backstop ? 256 : 64)}` })
      return void (page.holdRpc && method === 'eth_call' ? page.held.push(answer) : answer())
    }
    req.abort()
  })
  await page.goto(web.url)
  await page.waitForSelector('body[data-ready]')
  return page
}
const fill = (page, id, value) => page.$eval(`#${id}`, (box, v) => { box.value = v; box.dispatchEvent(new Event('input', { bubbles: true })) }, value)
const state = (page) => page.evaluate(() => ({
  pay: document.getElementById('pay').disabled ? 'off' : document.getElementById('pay').textContent,
  checks: document.querySelectorAll('#checks li').length,
  seen: !document.getElementById('seen').hidden,
  text: document.getElementById('checks').textContent,
}))
const type = (page, value) => page.$eval('#receipt', (box, v) => { box.value = v; box.dispatchEvent(new Event('input', { bubbles: true })) }, value)
const ready = (page) => page.waitForSelector('#pay:not([disabled])', { timeout: 30000 })
const settle = () => new Promise((r) => setTimeout(r, 1500))
const release = async (page) => { page.hold = false; page.held.splice(0).forEach((f) => f()); await settle() }
const held = async (page) => { for (let i = 0; !page.held.length; i++) { assert.ok(i < 200, 'the transaction was never asked for'); await new Promise((r) => setTimeout(r, 50)) } }

test('editing the receipt takes the old checks and the Reimburse button with it', async () => {
  const page = await open()
  await type(page, fx.receipt)
  await page.click('#open')
  await ready(page)
  assert.match((await state(page)).pay, /^Reimburse 0\.4 tUSD/)
  await type(page, 'somebody else entirely')
  assert.deepEqual(await state(page), { pay: 'off', checks: 0, seen: false, text: '' })
  assert.deepEqual(page.errors, [])
})

test('an answer that arrives after the receipt was changed is dropped', async () => {
  const page = await open()
  page.hold = true
  await type(page, fx.receipt)
  await page.click('#open')
  await held(page)
  await type(page, 'somebody else entirely')
  await release(page)
  assert.deepEqual(await state(page), { pay: 'off', checks: 0, seen: false, text: '' })
})

test('a slow first check does not overwrite a later one', async () => {
  const page = await open()
  page.hold = true
  await type(page, fx.receipt)
  await page.click('#open')
  await held(page)
  await type(page, 'not a receipt')
  await page.click('#open')
  await settle()
  await release(page)
  const now = await state(page)
  assert.equal(now.pay, 'off')
  assert.match(now.text, /Receipt rejected/)
  assert.equal(now.seen, false)
})

const tearOff = async (page) => {
  await fill(page, 'txid', read('../web/example.json').txid)
  await fill(page, 'ufvk', read('../web/example.json').ufvk)
  await page.click('#tear')
}
const made = (page) => page.evaluate(() => document.getElementById('receipts').textContent)

test('changing the transaction id or the key takes the receipts made from the old one off the screen', async () => {
  for (const id of ['txid', 'ufvk']) {
    const page = await open()
    await tearOff(page)
    await page.waitForSelector('#hand', { timeout: 30000 })
    await fill(page, id, 'something else')
    assert.equal(await made(page), '', `after editing #${id}`)
    assert.deepEqual(page.errors, [])
  }
})

test('receipts that arrive after the transaction id changed are dropped', async () => {
  const page = await open()
  page.hold = true
  await tearOff(page)
  await held(page)
  await fill(page, 'txid', 'another one')
  await release(page)
  assert.equal(await made(page), '')
})

test('an objection reason does not carry over to another receipt', async () => {
  const page = await open({ backstop: { address: `0x${'2'.repeat(40)}` } })
  const reason = () => page.$eval('#backstopReason', (box) => box.value)
  await fill(page, 'receipt', fx.receipt)
  await page.click('#open')
  await page.waitForFunction(() => !document.getElementById('seen').hidden)
  await fill(page, 'backstopReason', 'wrong merchant')
  await page.click('#open') // the same receipt again keeps what was typed about it
  await page.waitForFunction(() => !document.getElementById('seen').hidden)
  assert.equal(await reason(), 'wrong merchant')
  await fill(page, 'receipt', 'tearoff1.another')
  assert.equal(await reason(), '')
  assert.deepEqual(page.errors, [])
})

test('a claim is not sent for a receipt that changed while the wallet was connecting', async () => {
  const page = await open({ backstop: { address: `0x${'2'.repeat(40)}` } })
  await page.evaluate(() => {
    window.asked = []
    window.ethereum = {
      request: ({ method }) => {
        window.asked.push(method)
        if (method === 'eth_requestAccounts') return new Promise((r) => { window.connectNow = () => r([`0x${'1'.repeat(40)}`]) })
        if (method === 'eth_chainId') return Promise.resolve('0x61')
        if (method === 'wallet_switchEthereumChain') return Promise.resolve(null)
        return Promise.reject(new Error('not answered here'))
      },
    }
  })
  await type(page, fx.receipt)
  await page.click('#open')
  await ready(page)
  await page.$eval('#openClaim', (b) => b.click())
  await page.waitForFunction(() => window.connectNow, { timeout: 30000 })
  await type(page, 'somebody else entirely')
  await page.evaluate(() => window.connectNow())
  await page.waitForFunction(() => !document.getElementById('openClaim').disabled, { timeout: 30000 })
  assert.deepEqual(await page.evaluate(() => window.asked.filter((m) => m === 'eth_sendTransaction')), [])
  assert.match(await page.evaluate(() => document.body.textContent), /the receipt changed, so nothing was sent/)
})

test('a contract check that fails after the receipt changed says nothing about the new one', async () => {
  const page = await open()
  await type(page, fx.receipt)
  await page.click('#open')
  await ready(page)
  await settle()
  page.holdRpc = true
  await page.$eval('#contractCheck', (b) => b.click())
  await held(page)
  await type(page, 'somebody else entirely')
  page.holdRpc = false
  await release(page)
  await page.waitForFunction(() => !document.getElementById('contractCheck').disabled, { timeout: 30000 })
  assert.doesNotMatch(await page.evaluate(() => document.body.textContent), /Not accepted/)
})

test('a payment that was sent but cannot be confirmed is not called refused', async () => {
  const page = await open()
  const { treasurer } = read('../web/deployment.testnet.json')
  await page.evaluate((account) => {
    window.ethereum = {
      request: ({ method }) => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return Promise.resolve([account])
        if (method === 'eth_chainId') return Promise.resolve('0x61')
        if (method === 'wallet_switchEthereumChain') return Promise.resolve(null)
        if (method === 'eth_sendTransaction') return Promise.resolve(`0x${'ab'.repeat(32)}`)
        return Promise.reject(new Error(`not answered here: ${method}`))
      },
    }
  }, treasurer)
  await type(page, fx.receipt)
  await page.click('#open')
  await ready(page)
  page.noReceipt = true
  await page.click('#pay')
  await page.waitForFunction(() => /could not confirm|Refused/.test(document.getElementById('payResult').textContent), { timeout: 60000 })
  const said = await page.$eval('#payResult', (n) => n.textContent)
  assert.match(said, /Sent, but this page could not confirm/)
  assert.doesNotMatch(said, /Refused/)
  assert.ok(said.includes(`0x${'ab'.repeat(32)}`))
  assert.equal((await state(page)).pay, 'off')
})

test('a payment that was mined stays "Reimbursed" when the reads after it get no answer', async () => {
  const page = await open()
  const { treasurer } = read('../web/deployment.testnet.json')
  await page.evaluate((account) => {
    window.ethereum = {
      request: ({ method }) => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return Promise.resolve([account])
        if (method === 'eth_chainId') return Promise.resolve('0x61')
        if (method === 'wallet_switchEthereumChain') return Promise.resolve(null)
        if (method === 'eth_sendTransaction') return Promise.resolve(`0x${'ab'.repeat(32)}`)
        return Promise.reject(new Error(`not answered here: ${method}`))
      },
    }
  }, treasurer)
  await type(page, fx.receipt)
  await page.click('#open')
  await ready(page)
  page.mined = true
  await page.click('#pay')
  await page.waitForFunction(() => /Reimbursed once|could not confirm|Refused/.test(document.getElementById('payResult').textContent), { timeout: 60000 })
  const said = await page.$eval('#payResult', (n) => n.textContent)
  assert.match(said, /Reimbursed once/)
  assert.match(said, /could not be read just now/)
  assert.doesNotMatch(said, /could not confirm|Refused/)
  assert.ok(said.includes(`0x${'ab'.repeat(32)}`))
  assert.equal((await state(page)).pay, 'off')
  assert.deepEqual(page.errors, [])
})

test('a second #r= link in the same tab replaces the receipt on screen', async () => {
  const page = await open()
  await page.evaluate((r) => { location.hash = `r=${r}` }, fx.receipt)
  await ready(page)
  await page.evaluate((r) => { location.hash = `r=${r}xyz` }, fx.receipt)
  await page.waitForFunction(() => /Receipt rejected/.test(document.getElementById('checks').textContent), { timeout: 30000 })
  assert.equal(await page.$eval('#receipt', (n) => n.value), `${fx.receipt}xyz`)
  assert.equal((await state(page)).pay, 'off')
  assert.deepEqual(page.errors, [])
})

test('Copy link says whether it copied, and offers the link by hand when it could not', async () => {
  const page = await open()
  await tearOff(page)
  await page.waitForSelector('#copyLink', { timeout: 30000 })
  const offered = []
  page.on('dialog', (d) => { offered.push(d.defaultValue()); void d.dismiss() })
  const press = async (writeText, label) => {
    await page.evaluate((ok) => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => (ok ? Promise.resolve() : Promise.reject(new Error('refused'))) } }) }, writeText)
    await page.$eval('#copyLink', (b) => b.click())
    await page.waitForFunction((t) => document.getElementById('copyLink').textContent === t, { timeout: 10000 }, label)
  }
  await press(true, 'Copied')
  assert.deepEqual(offered, [])
  await press(false, 'Copy failed')
  for (let i = 0; !offered.length; i++) { assert.ok(i < 100, 'no link was offered'); await new Promise((r) => setTimeout(r, 50)) }
  assert.match(offered[0], /#r=/)
  assert.deepEqual(page.errors, [])
})

test('the link from "Copy link", pasted into the box, opens its receipt; other junk is still refused', async () => {
  const page = await open()
  await type(page, `${web.url}/#r=${fx.receipt}`)
  await page.click('#open')
  await ready(page)
  await type(page, `see ${web.url}/#r=${fx.receipt}`)
  await page.click('#open')
  await page.waitForFunction(() => /Receipt rejected/.test(document.getElementById('checks').textContent), { timeout: 30000 })
  assert.equal((await state(page)).pay, 'off')
  assert.deepEqual(page.errors, [])
})

/** A wallet whose eth_sendTransaction answers only when the test says so. */
const slowWallet = (page, account) => page.evaluate((account) => {
  window.ethereum = {
    request: ({ method }) => {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return Promise.resolve([account])
      if (method === 'eth_chainId') return Promise.resolve('0x61')
      if (method === 'wallet_switchEthereumChain') return Promise.resolve(null)
      if (method === 'eth_sendTransaction') return new Promise((r, no) => { window.send = () => r(`0x${'ab'.repeat(32)}`); window.decline = () => no(new Error('declined')) })
      return Promise.reject(new Error(`not answered here: ${method}`))
    },
  }
}, account)

const EARLIER = /About the receipt that was in the box when you pressed/

for (const [outcome, answer, wanted] of [['refused', 'decline', /Refused/], ['unconfirmed', 'send', /could not confirm/]]) {
  test(`a Reimburse that ends ${outcome} after the receipt changed says which receipt it is about`, async () => {
    const page = await open()
    await slowWallet(page, read('../web/deployment.testnet.json').treasurer)
    await type(page, fx.receipt)
    await page.click('#open')
    await ready(page)
    page.noReceipt = true
    await page.click('#pay')
    await page.waitForFunction(() => window.send, { timeout: 30000 })
    await type(page, 'somebody else entirely')
    await page.evaluate((a) => window[a](), answer)
    await page.waitForFunction((source) => new RegExp(source).test(document.getElementById('payResult').textContent), { timeout: 60000 }, wanted.source)
    assert.match(await page.$eval('#payResult', (n) => n.textContent), EARLIER)
    assert.deepEqual(page.errors, [])
  })
}

test('the same receipt reopened while its payment is being sent cannot be paid a second time', async () => {
  const page = await open()
  await slowWallet(page, read('../web/deployment.testnet.json').treasurer)
  await type(page, fx.receipt)
  await page.click('#open')
  await ready(page)
  page.noReceipt = true
  await page.click('#pay')
  await page.waitForFunction(() => window.send, { timeout: 30000 })
  await page.click('#open')
  await page.waitForFunction(() => /still being sent/.test(document.getElementById('payResult').textContent), { timeout: 30000 })
  await settle()
  assert.equal((await state(page)).pay, 'off')
  assert.equal(await page.$eval('#pay', (b) => b.textContent), 'Reimbursing…')
  // The wallet window is closed without signing: nothing was sent, so the button comes back.
  await page.evaluate(() => window.decline())
  await ready(page)
  assert.match((await state(page)).pay, /^Reimburse 0\.4 tUSD/)
  assert.doesNotMatch(await page.$eval('#payResult', (n) => n.textContent), /still being sent/)
  assert.deepEqual(page.errors, [])
})

test('a receipt reopened while its payment is being sent reads as paid once the payment is mined', async () => {
  const page = await open()
  await slowWallet(page, read('../web/deployment.testnet.json').treasurer)
  await type(page, fx.receipt)
  await page.click('#open')
  await ready(page)
  page.mined = true // and every contract read after the transaction receipt gets no answer
  await page.click('#pay')
  await page.waitForFunction(() => window.send, { timeout: 30000 })
  await page.click('#open')
  await page.waitForFunction(() => document.getElementById('pay').textContent === 'Reimbursing…', { timeout: 30000 })
  await page.evaluate(() => window.send())
  await page.waitForFunction(() => /Reimbursed once/.test(document.getElementById('payResult').textContent), { timeout: 60000 })
  await settle()
  assert.equal((await state(page)).pay, 'off')
  assert.equal(await page.$eval('#pay', (b) => b.textContent), 'Already reimbursed')
  assert.deepEqual(page.errors, [])
})

test('a reading taken before the payment was mined does not arm Reimburse again', async () => {
  const page = await open()
  await slowWallet(page, read('../web/deployment.testnet.json').treasurer)
  await type(page, fx.receipt)
  await page.click('#open')
  await ready(page)
  page.mined = page.keepReads = true
  await page.click('#pay')
  await page.waitForFunction(() => window.send, { timeout: 30000 })
  await settle()
  page.holdRpc = true
  await page.click('#open') // the pool is asked while the payment is still not in
  await held(page)
  await new Promise((r) => setTimeout(r, 500))
  page.holdRpc = false
  await page.evaluate(() => window.send())
  await page.waitForFunction(() => /Reimbursed once/.test(document.getElementById('payResult').textContent), { timeout: 60000 })
  await release(page) // now the old "not paid" answers arrive
  await page.waitForFunction(() => document.getElementById('checks').querySelectorAll('li').length > 1, { timeout: 30000 })
  await settle()
  assert.equal((await state(page)).pay, 'off')
  assert.equal(await page.$eval('#pay', (b) => b.textContent), 'Already reimbursed')
  assert.deepEqual(page.errors, [])
})

test('another step finishing does not light Reimburse for a payment that is sent but unconfirmed', async () => {
  const page = await open()
  await slowWallet(page, read('../web/deployment.testnet.json').treasurer)
  await type(page, fx.receipt)
  await page.click('#open')
  await ready(page)
  page.noReceipt = true
  await page.click('#pay')
  await page.waitForFunction(() => window.send, { timeout: 30000 })
  await page.evaluate(() => window.send())
  await page.waitForFunction(() => /could not confirm/.test(document.getElementById('payResult').textContent), { timeout: 60000 })
  assert.equal((await state(page)).pay, 'off')
  // The practice copy locks every button while it starts, then puts them back. Here it cannot start.
  page.noPracticeFile = true
  await page.$eval('#practice', (b) => b.click())
  await page.waitForFunction(() => /Could not start/.test(document.getElementById('practiceStatus').textContent), { timeout: 60000 })
  assert.equal((await state(page)).pay, 'off')
  assert.deepEqual(page.errors, [])
})

for (const [outcome, answer, mined, wanted] of [['refused', 'decline', false, /Refused/], ['mined', 'send', true, /Claim opened/]]) {
  test(`a claim that ends ${outcome} after the receipt changed says which receipt it is about`, async () => {
    const page = await open({ backstop: { address: `0x${'2'.repeat(40)}` } })
    await slowWallet(page, `0x${'1'.repeat(40)}`)
    await type(page, fx.receipt)
    await page.click('#open')
    await ready(page)
    page.mined = mined
    await page.$eval('#openClaim', (b) => b.click())
    await page.waitForFunction(() => window.send, { timeout: 30000 })
    await type(page, 'somebody else entirely')
    await page.evaluate((a) => window[a](), answer)
    await page.waitForFunction((source) => new RegExp(source).test(document.getElementById('backstopResult').textContent), { timeout: 60000 }, wanted.source)
    assert.match(await page.$eval('#backstopResult', (n) => n.textContent), EARLIER)
  })
}

test('a slow, older ledger read does not replace a newer one', async () => {
  const page = await open({ holdLedger: true })
  await slowWallet(page, read('../web/deployment.testnet.json').treasurer)
  await type(page, fx.receipt)
  await page.click('#open')
  await ready(page)
  page.mined = page.keepReads = true
  await page.click('#pay') // once mined, the page reads the ledger again
  await page.waitForFunction(() => window.send, { timeout: 30000 })
  await page.evaluate(() => window.send())
  const head = () => page.$eval('#ledgerHead', (n) => n.textContent)
  await page.waitForFunction(() => /on record/.test(document.getElementById('ledgerHead').textContent), { timeout: 60000 })
  page.failReads = true // the spare nodes do not answer it either
  await page.ledger()
  await settle()
  assert.match(await head(), /on record/)
  assert.deepEqual(page.errors, [])
})
