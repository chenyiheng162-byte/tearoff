// Records the demo video from the real page (headless Chrome screencast, no sound).
//   node scripts/record.mjs  ->  video/tearoff-demo.mp4
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'
import ffmpeg from '@ffmpeg-installer/ffmpeg'
import { ROOT } from './chain.mjs'
import { startDemo } from './demo.mjs'
import { HOME, CHROME } from './testnet/session.mjs'
import { decodeReceipt, parseMemo } from '../web/protocol.js'

const fx = JSON.parse(readFileSync(join(ROOT, 'fixtures/payment.json'), 'utf8'))
const ufvk = readFileSync(join(HOME, 'payer.ufvk'), 'utf8').trim()
const payee = parseMemo(fx.memo).payee
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const frameDir = join(ROOT, 'video/frames')
rmSync(frameDir, { recursive: true, force: true })
mkdirSync(frameDir, { recursive: true })


const demo = await startDemo({ rpcPort: 8547, webPort: 4175 })
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--mute-audio'] })
try {
  const page = await browser.newPage()
  await page.setViewport({ width: 1280, height: 800 })
  await page.goto(demo.url)
  await page.waitForSelector('body[data-ready]')

  const caption = async (text, ms = 4000) => {
    await page.evaluate((t) => {
      let c = document.getElementById('caption')
      if (!c) {
        c = document.body.appendChild(document.createElement('div'))
        c.id = 'caption'
        c.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);max-width:1000px;width:max-content;background:rgba(20,19,16,.93);color:#fff;font:600 21px/1.35 system-ui;padding:12px 20px;border-radius:10px;text-align:center;z-index:9'
      }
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
  await caption('Today you send a screenshot (easy to fake) or a viewing key (exposes everything).', 5000)
  await caption('Real Zcash testnet payment. BNB side here: a local fork of BSC testnet, with the real BNB Attestation Service.', 6000)
  await show('#payee')
  await page.type('#payee', payee, { delay: 12 })
  await caption('1. The contributor pays the merchant with a memo that names the pool and their BNB address.', 5500)
  await show('#txid')
  await page.type('#txid', fx.txid, { delay: 6 })
  await page.type('#ufvk', ufvk, { delay: 0 })
  await caption('The viewing key stays in this browser. It is used once, to derive the key of one output.', 4500)
  await page.click('#tear')
  await page.waitForSelector('#receiptOut', { timeout: 60000 })
  await show('#receiptOut')
  await caption('The receipt is torn off: transaction id, output number, and that output\'s key. Nothing else.', 5500)
  await page.click('#receipts button:nth-of-type(2)')
  await page.waitForSelector('#seen:not([hidden])', { timeout: 60000 })
  await show('#checks', 'start')
  await caption('2. The treasurer\'s browser downloads the transaction, recomputes its txid and opens that one output.', 6000)
  await show('#seen')
  await caption('The treasurer sees one amount, one merchant, one memo. Not the balance, not the history.', 5500)
  await show('#pay')
  await page.click('#pay')
  await page.waitForSelector('#payResult dl', { timeout: 150000 }).catch(async (e) => {
    console.error(await page.evaluate(() => [document.querySelector('#pay').disabled, document.querySelector('#payResult').innerText, document.querySelector('#checks').innerText]))
    throw e
  })
  await show('#payResult')
  await caption('3. Reimbursed: tUSD (a valueless demo token) to the address in the memo, plus a BAS attestation.', 6500)
  await page.click('#pay')
  await page.waitForSelector('#payResult .bad', { timeout: 60000 })
  await show('#payResult')
  await caption('Claim the same payment again: the pool refuses it.', 4500)
  await show('#flip')
  await page.click('#flip')
  await page.waitForSelector('#checks li.bad', { timeout: 60000 })
  await caption('Change one character of the key: nothing opens.', 4500)
  await show('header')
  await caption('Limits: the contract cannot verify Zcash (the treasurer does). Payee and amount are public on BNB Chain.', 6000)
  await caption('Testnet only. The Noir Wallet button is not tested against the extension. Built with AI assistance.', 5500)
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
}
