// The page against the REAL Noir Wallet extension, in headless Chrome. No mock.
// Needs an unpacked testnet build of the extension (see README):
//   NOIR_EXTENSION=/path/to/e2e-dist/testnet-build-check npm run test:noir
// Part 1 needs no wallet. Part 2 sets one up, and the extension asks for agreement to its Terms of
// Use on the way: read them, then add ACCEPT_NOIR_TERMS=1 to run it. The wallet is the public BIP39
// test phrase in a temporary profile: never send it anything of value.
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'
import { serve } from '../scripts/serve.mjs'
import { CHROME } from '../scripts/testnet/session.mjs'

const dir = process.env.NOIR_EXTENSION
if (!dir || !existsSync(join(dir, 'manifest.json'))) {
  console.error('Set NOIR_EXTENSION to an unpacked Noir Wallet testnet build.')
  process.exit(1)
}
const shots = process.env.SHOTS
const shot = async (page, name) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`) }) }

const web = await serve(4181)
const browser = await puppeteer.launch({
  executablePath: CHROME, headless: true, enableExtensions: [dir], args: ['--mute-audio'], protocolTimeout: 240000,
})
try {
  const worker = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 60000 })
  const id = new URL(worker.url()).host
  await detection()
  if (process.env.ACCEPT_NOIR_TERMS === '1') await walletButtons(id)
  else console.log('--  wallet part NOT run: it needs agreement to the Noir Wallet Terms of Use (ACCEPT_NOIR_TERMS=1)')
} catch (e) {
  for (const [i, p] of (await browser.pages()).entries()) await shot(p, `fail-${i}`).catch(() => {})
  throw e
} finally {
  await browser.close()
  web.stop()
}

async function openPage(url) {
  const page = await browser.newPage()
  await page.setViewport({ width: 1100, height: 900 })
  await page.goto(url)
  await page.waitForSelector('body[data-ready]')
  return page
}

/** Part 1: the page finds the injected provider, and says why when it cannot. */
async function detection() {
  const page = await openPage(web.url)
  await page.waitForFunction(() => window.noirwallet?.zcash && window.noirwallet?.ethereum, { timeout: 30000 })
  await page.click('#noirPayee')
  await new Promise((r) => setTimeout(r, 4000))
  const answer = await page.$eval('#noirStatus', (n) => n.innerText)
  assert.match(answer, /Waiting for Noir Wallet/) // the request reached the extension and is pending
  await shot(page, 'detected')
  console.log('ok  the page finds the real extension (Zcash and BNB Chain providers). Status line:', answer)

  await page.goto(web.url.replace('localhost', '127.0.0.1'))
  await page.waitForSelector('body[data-ready]')
  assert.equal(await page.evaluate(() => 'noirwallet' in window), false)
  await page.click('#noirPayee')
  await page.waitForFunction(() => /http:\/\/localhost/.test(document.querySelector('#noirStatus').innerText), { timeout: 10000 })
  console.log('ok  on 127.0.0.1 the extension is absent and the page says to use localhost')
  await page.close()
}

/** Part 2: BNB Chain address and viewing key through the extension's own approval windows. */
async function walletButtons(id) {
  const example = JSON.parse(readFileSync(new URL('../web/example.json', import.meta.url)))
  const PASSWORD = 'throwaway-test-password'
  const button = (page, name) => page.locator(`::-p-xpath(//button[normalize-space()="${name}" and not(@disabled)])`).setTimeout(90000)
  const radio = (page, name) => page.locator(`::-p-aria([role="radio"][name="${name}"])`).setTimeout(90000)

  const popup = await browser.newPage()
  await popup.setViewport({ width: 375, height: 640 })
  await popup.goto(`chrome-extension://${id}/index.html`)
  await button(popup, 'Import wallet').click()
  await radio(popup, '12 words').click()
  await button(popup, 'Continue').click()
  await popup.locator('input[type="text"]').fill(`${'abandon '.repeat(11)}about`)
  await button(popup, 'Continue').click()
  await popup.waitForSelector('::-p-text(Import Accounts)', { timeout: 60000 })
  await popup.locator('::-p-xpath(//*[normalize-space()="Zcash"]/following::*[@role="checkbox"][1])').click()
  await button(popup, 'Continue').click()
  await radio(popup, 'New Zcash Account').click()
  await button(popup, 'Continue').click()
  await popup.locator('::-p-xpath(//input[contains(@placeholder,"64 characters")])').fill(PASSWORD)
  await popup.locator('::-p-xpath(//input[@placeholder="Confirm password"])').fill(PASSWORD)
  await popup.click('[role="checkbox"]') // "I agree to the Terms of Use"
  await button(popup, 'Import Wallet').click()
  await button(popup, 'Got it').click()

  const page = await openPage(web.url)
  browser.on('targetcreated', async (target) => {
    if (target.type() !== 'page' || !target.url().startsWith(`chrome-extension://${id}/`)) return
    try {
      const w = await target.asPage()
      const share = await Promise.race([
        button(w, 'Connect').click().then(() => false),
        w.waitForSelector('::-p-xpath(//button[normalize-space()="Share viewing key"])', { timeout: 90000 }).then(() => true),
      ])
      if (!share) return
      await button(w, 'Share viewing key').click()
      await w.waitForSelector('[role="dialog"] [role="checkbox"]', { timeout: 30000 })
      await shot(w, 'share')
      await w.click('[role="dialog"] [role="checkbox"]') // "I understand the privacy risk", for a throwaway wallet
      await w.locator('::-p-xpath(//*[@role="dialog"]//button[normalize-space()="Share viewing key" and not(@disabled)])').click()
    } catch (e) { console.error('approval window:', e.message) }
  })
  await page.click('#noirPayee')
  await page.waitForFunction(() => /^tearoff1:97:0x/.test(document.querySelector('#memo').textContent), { timeout: 120000 })
  console.log('ok  "Use my Noir Wallet BNB address" filled', await page.$eval('#payee', (n) => n.value))

  await page.$eval('#txid', (n, v) => { n.value = v }, example.txid)
  await page.click('#tearNoir')
  // This wallet did not make the example payment, so the right answer is "sent no payment".
  await page.waitForFunction(() => /sent no Orchard|did not give|not installed|mainnet/i.test(document.querySelector('#receipts').innerText), { timeout: 120000 })
  await shot(page, 'tear')
  assert.match(await page.$eval('#receipts', (n) => n.innerText), /sent no Orchard or Ironwood payment/)
  console.log('ok  "Tear off with Noir Wallet": the page read the exported key and found no payment of this wallet in the example')
}
