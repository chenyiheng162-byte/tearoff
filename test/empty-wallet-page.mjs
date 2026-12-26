// The page in headless Chrome as a first-time visitor sees it: an empty wallet that knows only Ethereum
// mainnet, a phone-width screen, a dead first BSC node, and bad links. Needs Chrome and network (reads public BSC testnet).
//   npm run test:wallet-page
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import puppeteer from 'puppeteer-core'
import { serve } from '../scripts/serve.mjs'
import { CHROME } from '../scripts/testnet/session.mjs'
import { emptyWallet } from './empty-wallet.mjs'

let browser, web
before(async () => {
  web = await serve(4183)
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--mute-audio', ...(process.env.CI ? ['--no-sandbox'] : [])] })
})
after(async () => { await browser?.close(); web?.stop() })

async function open({ wallet = {}, width = 1100, hash = '', deadFirstNode = false } = {}) {
  const page = await (await browser.createBrowserContext()).newPage()
  page.errors = []
  page.on('pageerror', (e) => page.errors.push(e.message))
  await page.setViewport({ width, height: 800 })
  page.setDefaultNavigationTimeout(120000)
  if (wallet) await page.evaluateOnNewDocument(emptyWallet, wallet)
  if (deadFirstNode) {
    await page.setRequestInterception(true)
    page.on('request', (r) => (r.url().startsWith('https://bsc-testnet-rpc.publicnode.com') ? r.abort('connectionrefused') : r.continue()))
  }
  await page.goto(web.url + hash)
  await page.waitForSelector('body[data-ready]')
  return page
}
const text = (page, sel) => page.$eval(sel, (n) => n.innerText)

test('an empty wallet is not asked for anything until a button is pressed, and a phone screen does not scroll sideways', async () => {
  const page = await open({ width: 375 })
  await new Promise((r) => setTimeout(r, 3000))
  assert.deepEqual(await page.evaluate(() => window.__walletLog), [])
  const [scroll, inner] = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth])
  assert.ok(scroll <= inner, `page is ${scroll}px wide on a ${inner}px screen`)
  assert.deepEqual(page.errors, [])
})

test('the first BSC node is down: the pool ledger is still read', async () => {
  const page = await open({ deadFirstNode: true })
  await page.waitForFunction(() => /reimbursement\(s\) on record|not deployed|no reimbursements/i.test(document.querySelector('#ledgerHead').innerText), { timeout: 60000 })
  assert.doesNotMatch(await text(page, '#ledgerHead'), /not reachable/)
})

test('bad links open to a plain message, not a blank page or an error', async () => {
  for (const hash of ['#r=xxx', '#r=', '#r=tearoff1.%%%', '#r=%E0%A4%A']) {
    const page = await open({ hash })
    await new Promise((r) => setTimeout(r, 1500))
    assert.deepEqual(page.errors, [], hash)
    assert.match(await text(page, '#mode'), /BSC testnet/)
  }
})

test('without any wallet the Noir buttons say what to do instead', async () => {
  const page = await open({ wallet: null })
  await page.click('#noirPayee')
  await page.waitForFunction(() => /not installed/.test(document.querySelector('#noirStatus').innerText))
  assert.match(await text(page, '#noirStatus'), /Paste the transaction id/)
})

test('a phone screen does not scroll sideways once a backstop claim names an address', async () => {
  const page = await open({ width: 375 })
  await page.click('#practice')
  await page.waitForSelector('#pay:not([disabled])', { timeout: 120000 })
  await page.click('#openClaim')
  await page.waitForFunction(() => /Claim open/.test(document.querySelector('#backstopState').innerText), { timeout: 60000 })
  const [scroll, inner] = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth])
  assert.ok(scroll <= inner, `page is ${scroll}px wide on a ${inner}px screen`)
})
