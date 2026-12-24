// Records the demo video from the real page (headless Chrome screencast, no sound).
//   node scripts/record.mjs  ->  video/tearoff-demo.mp4
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'
import ffmpeg from '@ffmpeg-installer/ffmpeg'
import { ROOT } from './chain.mjs'
import { startDemo } from './demo.mjs'
import { serve } from './serve.mjs'
import { CHROME } from './testnet/session.mjs'
import { noirMock } from '../test/noir-mock.mjs'
import { decodeReceipt, parseMemo } from '../web/protocol.js'

const fx = JSON.parse(readFileSync(join(ROOT, 'fixtures/payment.json'), 'utf8'))
const { ufvk } = JSON.parse(readFileSync(join(ROOT, 'web/example.json'), 'utf8'))
const payee = parseMemo(fx.memo).payee
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const frameDir = join(ROOT, 'video/frames')
rmSync(frameDir, { recursive: true, force: true })
mkdirSync(frameDir, { recursive: true })


const demo = await startDemo({ rpcPort: 8547, webPort: 4175 })
let hosted
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--mute-audio'] })
try {
  const page = await browser.newPage()
  await page.setViewport({ width: 1280, height: 800 })
  await page.evaluateOnNewDocument(noirMock, { ufvk, payee })
  await page.goto(demo.url)
  await page.waitForSelector('body[data-ready]')
  // The page scrolls above a caption bar, so captions never cover it.
  const captionBar = () => page.addStyleTag({ content: 'html{overflow:hidden}body{height:690px;overflow:auto}#caption{position:fixed;left:0;right:0;bottom:0;height:110px;display:flex;align-items:center;justify-content:center;background:#141310;color:#fff;font:600 21px/1.35 system-ui;padding:0 60px;text-align:center}' })
  await captionBar()

  const caption = async (text, ms = 4000) => {
    await page.evaluate((t) => {
      const c = document.getElementById('caption') ?? document.documentElement.appendChild(Object.assign(document.createElement('div'), { id: 'caption' }))
      c.textContent = t
    }, text)
    await sleep(ms)
  }
  const show = async (sel, block = 'center') => {
    await page.evaluate((s, b) => document.querySelector(s).scrollIntoView({ behavior: 'smooth', block: b }), sel, block)
    await sleep(800)
  }

  const frames = []
  const cdp = await page.createCDPSession()
  cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const file = join(frameDir, `${String(frames.length).padStart(5, '0')}.jpg`)
    writeFileSync(file, Buffer.from(data, 'base64'))
    frames.push({ file, at: metadata.timestamp })
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
  })
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 90, everyNthFrame: 1 })

  await caption('Tearoff: you paid for something in shielded ZEC. Get paid back on BNB Chain.', 4500)
  await caption('A screenshot is easy to fake. A viewing key shows everything. Tearoff shows one payment.', 5000)
  await caption('Real Zcash testnet payment. BNB side here: a local fork of BSC testnet with the real BNB Attestation Service.', 6000)
  await show('#payee')
  await page.click('#noirPayee')
  await caption('SIMULATED Noir Wallet (a mock provider, not the extension): it fills in the BNB address.', 5500)
  await show('#txid')
  await page.type('#txid', fx.txid, { delay: 6 })
  await caption('1. The contributor paid the merchant with that memo. Now: "Tear off with Noir Wallet".', 4500)
  await page.click('#tearNoir')
  await page.waitForSelector('#receiptOut', { timeout: 60000 })
  await show('#receiptOut')
  await caption('SIMULATED wallet export. The viewing key is used once, in the browser, to derive one output\'s key.', 6000)
  await page.click('#hand')
  await page.waitForSelector('#seen:not([hidden])', { timeout: 60000 })
  await show('#checks', 'start')
  await caption('2. The treasurer\'s browser downloads the transaction, recomputes its txid and opens that one output.', 6000)
  await show('#seen')
  await caption('One amount, one merchant, one memo. Not the balance, not the history.', 5000)
  await show('#pay')
  await page.click('#pay')
  await page.waitForSelector('#payResult dl', { timeout: 150000 })
  await show('#payResult')
  await caption('3. Reimbursed: tUSD (a valueless demo token) to the address in the memo, plus a BAS record.', 6000)
  await show('#open')
  await page.click('#open')
  await page.waitForSelector('#recordMatch', { timeout: 60000 })
  await show('#recordMatch')
  await caption('Open the same receipt again, in any browser: already paid. The BAS record matches the receipt.', 6000)
  await show('#ledger')
  await caption('The pool ledger is read back from BAS. No merchant, memo or transaction id is published.', 5500)
  await show('#flip')
  await page.click('#flip')
  await page.waitForSelector('#checks li.bad', { timeout: 60000 })
  await show('#checks')
  await caption('Change one character of the key: nothing opens.', 4500)
  // Last scene: the page exactly as hosted, reading the public testnet instead of the fork.
  demo.stop()
  hosted = await serve(4175)
  await page.goto(hosted.url)
  await page.waitForSelector('body[data-ready]')
  await captionBar()
  await caption('Now without the fork: the page as hosted, on PUBLIC BSC testnet. One button, no wallet. It also asks the pool for a second claim: refused.', 3500)
  await page.click('#tour')
  await page.waitForSelector('#steps[data-done]', { timeout: 120000 })
  await show('#evidence', 'end')
  await caption('The real reimbursement is on BSC testnet: tx 0x1dd303c3...4b8161128. Follow the links to check it.', 7000)
  await caption('For DAO and grant treasuries: repay ZEC-funded expenses from BNB Chain, once per payment.', 5500)
  await show('header')
  await caption('Limits: the contract cannot verify Zcash (the treasurer does). Payee and token amount are public.', 6000)
  await caption('Testnet only. Noir Wallet approvals were tested against a mock only. Built with AI assistance.', 5500)
  await cdp.send('Page.stopScreencast')

  const end = Date.now() / 1000
  const list = frames.map((f, i) => `file '${f.file}'\nduration ${Math.max(0.02, (frames[i + 1]?.at ?? end) - f.at).toFixed(3)}`)
  list.push(`file '${frames.at(-1).file}'`)
  writeFileSync(join(frameDir, 'list.txt'), list.join('\n'))
  const out = join(ROOT, 'video/tearoff-demo.mp4')
  execFileSync(ffmpeg.path, ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', join(frameDir, 'list.txt'),
    '-vf', 'fps=25,scale=1280:800,format=yuv420p', '-c:v', 'libx264', '-crf', '23', '-threads', '2', '-an', out])
  console.log(out, frames.length, 'frames')
} finally {
  await browser.close()
  demo.stop()
  hosted?.stop()
}
