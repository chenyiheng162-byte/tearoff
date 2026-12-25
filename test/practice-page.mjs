// The hosted page's practice copy in headless Chrome, at phone and desktop width: reimburse, refuse a second claim, then claim
// without the treasurer. No anvil: only web/ is served. Needs Google Chrome and network access.  npm run test:practice
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import puppeteer from 'puppeteer-core'
import { serve } from '../scripts/serve.mjs'
import { CHROME } from '../scripts/testnet/session.mjs'

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url)))
assert.ok(!existsSync(new URL('../web/deployment.local.json', import.meta.url)), 'stop `npm run demo` first: the page would use its fork')
// The public full node allows about 5 calls a minute: the page gets its saved real answers, as in ui.test.mjs.
const saved = read('../fixtures/onchain.json')
const config = read('../web/config.json')
const web = await serve(Number(process.env.PORT ?? 4177))
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--mute-audio', ...(process.env.CI ? ['--no-sandbox'] : [])] })
const text = (page, sel) => page.$eval(sel, (n) => n.innerText)
const waitText = (page, sel, pattern) => page.waitForFunction((s, p) => new RegExp(p, 's').test(document.querySelector(s).innerText), { timeout: 120000 }, sel, pattern.source)

async function open(width, nodeDown = false) {
  const page = await (await browser.createBrowserContext()).newPage()
  await page.setViewport({ width, height: 812 })
  page.asked = new Set()
  page.problems = []
  page.on('pageerror', (e) => page.problems.push(e.message))
  await page.setRequestInterception(true)
  page.on('request', (req) => {
    if (req.url().startsWith(config.rpc) && req.method() === 'POST') for (const c of [JSON.parse(req.postData())].flat()) page.asked.add(c.method)
    if (!req.url().startsWith(saved.fullNode)) return void req.continue()
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' }
    if (req.method() === 'OPTIONS') return void req.respond({ status: 204, headers })
    if (nodeDown) return void req.respond({ status: 429, headers, body: '' })
    const { hash, confirmations, txids, header } = saved.node
    const result = JSON.parse(req.postData()).method === 'getblock' ? { hash, confirmations, tx: txids } : header
    req.respond({ status: 200, headers, contentType: 'application/json', body: JSON.stringify({ result }) })
  })
  await page.goto(web.url, { timeout: 120000 })
  await page.waitForSelector('body[data-ready]')
  return page
}
async function practice(page) {
  const t = Date.now()
  await page.click('#practice')
  await page.waitForSelector('#pay:not([disabled])', { timeout: 120000 })
  assert.match(await text(page, '#mode'), /PRACTICE COPY/)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'horizontal overflow')
  return ((Date.now() - t) / 1000).toFixed(1)
}
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/tear-${name}.png`, fullPage: true }) }

try {
  for (const width of [390, 1280]) {
    const page = await open(width)
    await shot(page, `start-${width}`)
    console.log(`${width}px: practice copy ready in ${await practice(page)} s`)
    await waitText(page, '#ledgerHead', /^0 reimbursement/)
    await page.click('#pay')
    await waitText(page, '#payResult', /Reimbursed once.*practice copy in this tab.*0\.4 tUSD/)
    await waitText(page, '#ledgerHead', /^1 reimbursement/)
    // Asking twice is one click away, and step 3 says why it is closed.
    await page.click('#again')
    await waitText(page, '#againResult', /AlreadyClaimed/)
    await waitText(page, '#backstopState', /already reimbursed this payment.*Start over/)
    await page.click('#open')
    await page.waitForSelector('#again', { timeout: 120000 })
    assert.match(await text(page, '#recordMatch'), /^yes: 0\.4 tUSD/)
    await page.click('#again')
    await waitText(page, '#againResult', /AlreadyClaimed.*unused claim key would go through/)
    await shot(page, `paid-${width}`)
    // The one-button replay also works on the copy.
    await page.click('#tour')
    await page.waitForSelector('#steps[data-done]', { timeout: 120000 })
    assert.equal((await page.$$('#steps li.bad')).length, 0, await text(page, '#steps'))
    assert.match(await text(page, '#steps'), /practice copy in this tab already reimbursed/)

    // A second visitor whose treasurer never answers.
    const silent = await open(width)
    await practice(silent)
    await silent.click('#contractCheck')
    await silent.waitForSelector('#contractRows', { timeout: 120000 })
    await silent.click('#openClaim')
    await waitText(silent, '#backstopState', /Claim open: 0\.4 tUSD.*treasurer can object until/)
    await silent.click('#backstopPay')
    await waitText(silent, '#backstopState', /Settled through the backstop: 0\.4 tUSD/)
    assert.match(await text(silent, '#pay'), /Already paid through the backstop/)
    await waitText(silent, '#ledgerHead', /500 tUSD left in the pool.*own fund.*199\.6 tUSD/)
    await shot(silent, `silent-${width}`)
    // Start over from step 3: the payment is unpaid again. This time the treasurer objects, and the claim is dead.
    const reopened = async () => {
      await silent.click('#practiceAgain')
      await waitText(silent, '#ledgerHead', /^0 reimbursement.*200 tUSD/)
      await silent.waitForSelector('#pay:not([disabled])', { timeout: 120000 })
      await waitText(silent, '#backstopState', /No claim is open/)
      await silent.click('#openClaim')
      await waitText(silent, '#backstopState', /Claim open/)
      await waitText(silent, '#pay', /Reimburse 0\.4/)
    }
    await reopened()
    await silent.click('#backstopObject summary')
    await silent.type('#backstopReason', 'Not an agreed expense')
    await silent.click('#objectSend')
    await waitText(silent, '#backstopState', /treasurer objected/)
    // And a treasurer who pays while a claim is waiting: the claim closes without a second payout.
    await reopened()
    await silent.click('#pay')
    await waitText(silent, '#backstopState', /reimbursed it since, so this claim will pay nothing/)
    await silent.click('#backstopPay')
    await waitText(silent, '#backstopResult', /Closed without paying/)
    await waitText(silent, '#ledgerHead', /^1 reimbursement.*499\.6 tUSD.*200 tUSD/)
    for (const p of [page, silent]) {
      assert.deepEqual(p.problems, [])
      assert.ok([...p.asked].every((m) => ['eth_call', 'eth_getCode', 'eth_getStorageAt', 'eth_blockNumber'].includes(m)), `only reads go to the public node: ${[...p.asked]}`)
    }
    console.log(`${width}px: reimbursed, second claim refused, claim without the treasurer settled, objected to, and closed by a late reimbursement; public node asked only for ${[...page.asked].join(', ')}`)
  }
  // The public full node allows about 5 calls a minute. When it refuses, the practice copy goes on with the page's own copy of the block.
  const busy = await open(390, true)
  await practice(busy)
  assert.match(await text(busy, '#checks'), /page's own copy.*rate limited.*Depth, by lightwalletd alone/s)
  await busy.click('#openClaim')
  await waitText(busy, '#backstopState', /Claim open/)
  await busy.click('#tour')
  await busy.waitForSelector('#steps[data-done]', { timeout: 120000 })
  assert.match(await text(busy, '#steps'), /page's own copy of block/)
  assert.equal((await busy.$$('#steps li.bad')).length, 0, await text(busy, '#steps'))
  console.log('busy full node: the saved block is used and named')
  // A dead public node: say so and leave the page as it was.
  const page = await open(390)
  await page.evaluate((rpc) => {
    const real = window.fetch
    window.fetch = (u, o) => (String(u.url ?? u).startsWith(rpc) ? Promise.reject(new Error('offline')) : real(u, o))
  }, config.rpc)
  await page.click('#practice')
  await waitText(page, '#practiceStatus', /Could not start: the public BSC testnet node did not answer/)
  assert.match(await text(page, '#mode'), /BNB side: BSC testnet\./)
  console.log('dead node: reported, page unchanged')
} finally {
  await browser.close()
  web.stop()
}
