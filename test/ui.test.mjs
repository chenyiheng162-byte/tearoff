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

before(async () => { browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--mute-audio'] }) })
after(async () => { await browser?.close(); demo?.stop() })

/** A page in its own browser context: separate storage, like another browser. */
async function open(url, mock) {
  const page = await (await browser.createBrowserContext()).newPage()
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
    assert.equal((await page.$$('#checks li.ok')).length, 3)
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
  assert.equal((await page.$$('#steps li')).length, 5)
  assert.equal((await page.$$('#steps li.bad')).length, 0)
  assert.match(await text(page, '#steps'), /local fork already reimbursed/)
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
    const { reimbursement } = read('../web/deployment.testnet.json')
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
  assert.deepEqual(await page.evaluate(() => window.noirCalls), ['eth_requestAccounts', 'zcash_requestAccounts', 'zcash_exportViewingKey'])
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
