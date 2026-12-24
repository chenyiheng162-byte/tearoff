// The page in headless Chrome: real Zcash testnet data, a local BSC testnet fork, a MOCK Noir Wallet.
// Needs Google Chrome and network access.  npm run test:ui
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import puppeteer from 'puppeteer-core'
import { startDemo } from '../scripts/demo.mjs'
import { serve } from '../scripts/serve.mjs'
import { CHROME } from '../scripts/testnet/session.mjs'
import { parseMemo } from '../web/protocol.js'
import { noirMock } from './noir-mock.mjs'

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url)))
const example = read('../web/example.json')
const fx = read('../fixtures/payment.json')
const payee = parseMemo(fx.memo).payee
const r_ock = fx.receipt.split('.').at(-1)
let browser, demo

before(async () => { browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--mute-audio', ...(process.env.CI ? ['--no-sandbox'] : [])] }) })
after(async () => { await browser?.close(); demo?.stop() })

// The public full node allows about 5 calls a minute, so here the page gets its SAVED real answers
// (fixtures/onchain.json). lightwalletd and BSC are still asked live. `npm run verify` is the live check.
const saved = read('../fixtures/onchain.json')
let nodeDown = false
async function replay(page) {
  await page.setRequestInterception(true)
  page.on('request', (req) => {
    if (!req.url().startsWith(saved.fullNode)) return void req.continue()
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' }
    if (req.method() === 'OPTIONS') return void req.respond({ status: 204, headers })
    if (nodeDown) return void req.respond({ status: 429, headers })
    const { method } = JSON.parse(req.postData())
    const { hash, confirmations, txids, header } = saved.node
    const result = method === 'getblock' ? { hash, confirmations, tx: txids } : header
    req.respond({ status: 200, headers, contentType: 'application/json', body: JSON.stringify({ result }) })
  })
}

/** A page in its own browser context: separate storage, like another browser. */
async function open(url, mock) {
  const page = await (await browser.createBrowserContext()).newPage()
  page.setDefaultNavigationTimeout(120000) // like the other waits: a busy machine is not a failure
  await replay(page)
  if (mock) await page.evaluateOnNewDocument(noirMock, mock)
  await page.goto(url)
  await page.waitForSelector('body[data-ready]')
  return page
}
const text = (page, sel) => page.$eval(sel, (n) => n.innerText)
const waitText = (page, sel, pattern) => page.waitForFunction(
  (s, p) => new RegExp(p).test(document.querySelector(s).innerText), { timeout: 120000 }, sel, pattern.source)

test('static page without a deployment: the real receipt is checked, not rejected', { skip: existsSync(new URL('../web/deployment.testnet.json', import.meta.url)) }, async () => {
  const web = await serve(4177)
  try {
    const page = await open(web.url)
    await page.click('#example')
    await page.waitForSelector('#seen:not([hidden])', { timeout: 120000 })
    assert.equal((await page.$$('#checks li.bad')).length, 0)
    assert.equal((await page.$$('#checks li.ok')).length, 8)
    assert.match(await text(page, '#handCheck'), /Check it yourself/)
    assert.match(await text(page, '#checks li.na'), /no pool is deployed/)
    assert.equal(await page.$eval('#pay', (b) => b.disabled), true)
  } finally {
    web.stop()
  }
})

test('one reimbursement across two browsers; the second one reads the BAS record', async () => {
  demo = await startDemo({ rpcPort: 8548, webPort: 4176 })
  const first = await open(demo.url)
  const second = await open(demo.url)
  for (const page of [first, second]) {
    await page.click('#example')
    await page.waitForSelector('#pay:not([disabled])', { timeout: 120000 })
  }
  await first.click('#pay')
  await waitText(first, '#payResult', /Reimbursed once/)
  await second.click('#pay') // opened before the payment, so its button was still live
  await waitText(second, '#payResult', /Refused: .*AlreadyClaimed/)

  const third = await open(demo.url)
  await third.click('#example')
  await third.waitForSelector('#recordMatch', { timeout: 120000 })
  assert.match(await text(third, '#recordMatch'), /^yes: 0\.4 tUSD/)
  assert.equal(await third.$eval('#pay', (b) => b.disabled), true)
  await waitText(third, '#ledgerHead', /1 reimbursement/)
})

test('one button runs the whole flow', async () => {
  const page = await open(demo.url)
  await page.click('#tour')
  await page.waitForSelector('#steps[data-done]', { timeout: 120000 })
  assert.equal((await page.$$('#steps li')).length, 7)
  assert.match(await text(page, '#steps'), /checked that block's proof of work itself, and that the output the receipt opens is in it/)
  // The panel must also open after this button, which first puts a "Hand it to the treasurer" button on the page.
  assert.equal(await page.$eval('#handCheck', (n) => n.hidden), false)
  assert.ok((await page.$eval('#handFacts', (n) => n.textContent)).includes(saved.node.hash))
  assert.match(await text(page, '#order'), /^ok: Zcash block/)
  assert.equal((await page.$$('#steps li.bad')).length, 0)
  assert.match(await text(page, '#steps'), /local fork already reimbursed/)
  assert.match(await text(page, '#steps'), /on its own: the backstop contract was handed the Zcash block/)
  await page.click('#again')
  await waitText(page, '#againResult', /AlreadyClaimed.*unused claim key would go through/)
})

test('the page as hosted (public BSC testnet): the flow ends on the real record and links to it', { skip: !existsSync(new URL('../web/deployment.testnet.json', import.meta.url)) }, async () => {
  demo.stop() // removes deployment.local.json, so the page reads the public deployment
  const web = await serve(4178)
  try {
    const page = await open(web.url)
    await page.click('#tour')
    await page.waitForSelector('#steps[data-done]', { timeout: 120000 })
    assert.equal((await page.$$('#steps li.bad')).length, 0)
    assert.match(await text(page, '#steps'), /BSC testnet already reimbursed/)
    assert.match(await text(page, '#steps'), /refused by the pool contract \(AlreadyClaimed\)/)
    const { reimbursement, backstop } = read('../web/deployment.testnet.json')
    // A public node runs the on-chain check: at its address once deployed, with lent bytecode until then.
    assert.match(await text(page, '#steps'), backstop ? /backstop contract was handed/ : /not deployed yet, so its bytecode was lent.*0\.01 TAZ/)
    assert.equal(await page.$eval('#backstopLent', (n) => n.hidden), !!backstop)
    await page.click('#contractCheck')
    await page.waitForSelector('#contractRows', { timeout: 120000 })
    assert.equal((await page.$$('#contractRows li.ok')).length, 5)
    if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/hosted.png', fullPage: true })
    if (!backstop) for (const id of ['backstopOpen', 'backstopPay', 'backstopObject']) assert.equal(await page.$eval('#' + id, (n) => n.hidden), true)
    assert.ok(await page.$(`#evidence a[href$="${reimbursement.tx}"]`))
  } finally {
    web.stop()
    demo = await startDemo({ rpcPort: 8549, webPort: 4179 })
  }
})

/** Pastes a batch, waits for the verdict and returns the list, the summary and the CSV. */
async function batch(page, lines) {
  await page.click('#batchBox summary')
  await page.$eval('#batch', (n, v) => { n.value = v }, lines.join('\n'))
  await page.click('#batchCheck')
  await page.waitForSelector('#batchCsv:not([hidden])', { timeout: 120000 })
  const csv = await page.$eval('#batchCsv', async (a) => (await (await fetch(a.href)).text()))
  return { rows: await page.$$eval('#batchList li', (l) => l.map((n) => n.className)), summary: await text(page, '#batchSummary'), csv }
}
const flipped = fx.receipt.slice(0, -1) + (fx.receipt.endsWith('0') ? '1' : '0')

test('batch of three (one repeat, one broken): only one is counted and the CSV says why', async () => {
  const fresh = await startDemo({ rpcPort: 8547, webPort: 4175 })
  try {
    const page = await open(fresh.url)
    const out = await batch(page, [fx.receipt, fx.receipt, flipped])
    assert.deepEqual(out.rows, ['valid', 'duplicate', 'rejected'])
    assert.match(out.summary, /^Valid total: 0\.01 TAZ \(0\.4 tUSD\) from 1 receipt.*Still to reimburse: 0\.4 tUSD \(1\).*1 duplicate, 1 rejected, 0 not checked/)
    const lines = out.csv.trim().split('\r\n')
    assert.equal(lines.length, 4)
    assert.match(lines[1], /^"1","valid",""/)
    assert.match(lines[2], /^"2","duplicate","same payment as line 1"/)
    assert.match(lines[3], /^"3","rejected",".*does not open/)
    assert.ok(!out.csv.includes(r_ock), 'the one-output key is not exported')
    await page.click('#batchList button') // paying stays one receipt at a time
    await page.waitForSelector('#pay:not([disabled])', { timeout: 120000 })
    await page.click('#pay')
    await waitText(page, '#payResult', /Reimbursed once/)
    assert.equal(await page.$eval('#batchCsv', (a) => a.hidden), true, 'a payment withdraws the outdated CSV')
    assert.match(await text(page, '#batchSummary'), /reimbursed after this check/)
    await page.click('#batchExample') // the same three lines, filled in for a visitor
    await waitText(page, '#batchSummary', /Still to reimburse: 0 tUSD \(0\)\. Already reimbursed: 1/)
    const after = await page.$eval('#batchCsv', async (a) => (await (await fetch(a.href)).text()))
    assert.match(after.split('\r\n')[1], /^"1","reimbursed",.*"0x[0-9a-f]{64}"$/)
    await page.type('#batch', ' ')
    assert.equal(await page.$eval('#batchCsv', (a) => a.hidden), true, 'an edited paste drops the old result')
  } finally {
    fresh.stop()
    // stop() removes deployment.local.json; put the shared demo's file back for the tests that follow.
    writeFileSync(new URL('../web/deployment.local.json', import.meta.url), JSON.stringify({ ...demo.deployment, local: true, rpc: demo.rpc }, null, 2) + '\n')
  }
})

test('without the second source the receipt cannot be paid, and a batch says not checked', async () => {
  const fresh = await startDemo({ rpcPort: 8546, webPort: 4174 })
  nodeDown = true
  try {
    const page = await open(fresh.url)
    await page.click('#example')
    await page.waitForSelector('#seen:not([hidden])', { timeout: 120000 })
    assert.match(await text(page, '#checks li.bad'), /rate limited/)
    assert.equal(await page.$eval('#pay', (b) => b.disabled), true)
    assert.deepEqual((await batch(page, [fx.receipt])).rows, ['unchecked'])
    nodeDown = false // the failure is not remembered
    await page.click('#open')
    await page.waitForSelector('#pay:not([disabled])', { timeout: 120000 })
  } finally {
    nodeDown = false
    fresh.stop()
    writeFileSync(new URL('../web/deployment.local.json', import.meta.url), JSON.stringify({ ...demo.deployment, local: true, rpc: demo.rpc }, null, 2) + '\n')
  }
})

test('no treasurer: the contract checks the payment, a claim is opened, and it pays once', async () => {
  const fresh = await startDemo({ rpcPort: 8561, webPort: 4191 })
  const shots = process.env.SHOTS
  const shot = async (page, name) => { if (shots) await page.screenshot({ path: shots + '/' + name + '.png', fullPage: true }) }
  try {
    const page = await open(fresh.url)
    await page.click('#contractCheck') // nothing pasted: it takes the example
    await page.waitForSelector('#contractRows', { timeout: 120000 })
    assert.equal((await page.$$('#contractRows li.ok')).length, 5)
    assert.match(await text(page, '#contractRows'), /0\.01 TAZ to Test hosting co\..*decrypted on BNB Chain/s)
    await waitText(page, '#backstopState', /No claim is open/)
    await shot(page, 'checked')

    const treasurer = await open(fresh.url)
    await treasurer.click('#example')
    await treasurer.waitForSelector('#pay:not([disabled])', { timeout: 120000 })

    await page.click('#openClaim')
    await waitText(page, '#backstopState', /Claim open: 0\.4 tUSD.*treasurer can object until/)
    await shot(page, 'open')
    await page.click('#backstopPay')
    await waitText(page, '#backstopState', /Settled through the backstop: 0\.4 tUSD/)
    assert.match(await text(page, '#pay'), /Already paid through the backstop/)
    assert.equal(await page.$eval('#pay', (b) => b.disabled), true)

    await treasurer.click('#pay') // opened before the claim, so its button was still live
    await waitText(treasurer, '#payResult', /Refused: .*backstop already paid/)
  } finally {
    fresh.stop()
    if (demo) writeFileSync(new URL('../web/deployment.local.json', import.meta.url), JSON.stringify({ ...demo.deployment, local: true, rpc: demo.rpc }, null, 2) + '\n')
  }
})

test('the treasurer can object, and an ordinary reimbursement closes the way through the backstop', async () => {
  const fresh = await startDemo({ rpcPort: 8562, webPort: 4192 })
  try {
    const page = await open(fresh.url)
    await page.click('#example')
    await page.waitForSelector('#openClaim', { visible: true, timeout: 120000 })
    await page.click('#openClaim')
    await waitText(page, '#backstopState', /Claim open/)
    await page.click('#backstopObject summary')
    await page.click('#objectSend')
    await waitText(page, '#backstopResult', /Write the reason first/)
    await page.type('#backstopReason', 'Not an agreed expense')
    await page.click('#objectSend')
    await waitText(page, '#backstopState', /treasurer objected/)
    await page.click('#pay') // the treasurer may still pay the normal way
    await waitText(page, '#payResult', /Reimbursed once/)
    await page.click('#open')
    await waitText(page, '#backstopState', /already reimbursed this payment/)
    assert.equal(await page.$eval('#backstopOpen', (n) => n.hidden), true)
  } finally {
    fresh.stop()
    if (demo) writeFileSync(new URL('../web/deployment.local.json', import.meta.url), JSON.stringify({ ...demo.deployment, local: true, rpc: demo.rpc }, null, 2) + '\n')
  }
})

test('empty input gets a plain sentence', async () => {
  const page = await open(demo.url)
  await page.click('#tear')
  await waitText(page, '#receipts', /64-character/)
  await page.type('#txid', fx.txid)
  await page.click('#tear')
  await waitText(page, '#receipts', /Enter the viewing key/)
  await page.click('#open')
  await waitText(page, '#checks', /Paste a receipt first/)
  await page.click('#tearNoir')
  await waitText(page, '#receipts', /Noir Wallet is not installed/)
})

test('Noir adapter against a mock: payee address, viewing key export, same receipt', async () => {
  const page = await open(demo.url, { ufvk: example.ufvk, payee })
  await page.click('#noirPayee')
  await page.waitForFunction(() => document.querySelector('#memo').textContent.startsWith('tearoff1:'))
  assert.equal(await text(page, '#memo'), fx.memo)
  await page.type('#txid', fx.txid)
  await page.click('#tearNoir')
  await page.waitForSelector('#receiptOut', { timeout: 120000 })
  assert.equal(await page.$eval('#receiptOut', (n) => n.value), fx.receipt)
  assert.deepEqual(await page.evaluate(() => window.noirCalls), ['eth_requestAccounts', 'zcash_getAccounts', 'zcash_requestAccounts', 'zcash_exportViewingKey'])
})

test('Noir adapter against a mock: the payment request, then the receipt, with one connection window', async () => {
  const page = await open(demo.url, { ufvk: example.ufvk, payee, txid: fx.txid })
  await page.click('#noirPayee')
  await page.waitForFunction(() => document.querySelector('#memo').textContent.startsWith('tearoff1:'))
  await page.click('#noir')
  await waitText(page, '#noirStatus', /Broadcast [0-9a-f]{64}\. Next/)
  const { merchants } = read('../web/config.json')
  assert.deepEqual((await page.evaluate(() => window.noirSent)).flat(), [{ to: merchants[0].address, amount: '0.01', memo: fx.memo, fundingSource: 'shielded' }])
  assert.equal(await page.$eval('#txid', (n) => n.value), fx.txid)
  await page.click('#tearNoir')
  await page.waitForSelector('#receiptOut', { timeout: 120000 })
  assert.equal(await page.$eval('#receiptOut', (n) => n.value), fx.receipt)
  assert.equal((await page.evaluate(() => window.noirCalls)).filter((m) => m === 'zcash_requestAccounts').length, 1)
})

test('Noir adapter refuses a mainnet wallet before asking for its key', async () => {
  const page = await open(demo.url, { ufvk: example.ufvk, payee, shielded: 'u1mainnet' })
  await page.type('#txid', fx.txid)
  await page.click('#tearNoir')
  await waitText(page, '#receipts', /Testnet Mode/)
  assert.ok(!(await page.evaluate(() => window.noirCalls)).includes('zcash_exportViewingKey'))
})

test('the example key button fills step 1', async () => {
  const page = await open(demo.url)
  await page.click('#exampleKey')
  await page.click('#tear')
  await page.waitForSelector('#receiptOut', { timeout: 120000 })
  assert.equal(await page.$eval('#receiptOut', (n) => n.value), fx.receipt)
})
