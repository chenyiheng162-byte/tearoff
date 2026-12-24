// Records the demo video from the hosted page: real screenshots of real states on public testnets, no mock, no sound.
// The terminal scenes run the two curl commands the page prints and show their actual output.
//   node scripts/record.mjs  ->  video/tearoff-demo.mp4   (the public full node is rate limited; wait a minute between runs)
import { writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'
import ffmpeg from '@ffmpeg-installer/ffmpeg'
import { ROOT } from './chain.mjs'
import { CHROME } from './testnet/session.mjs'

const URL_ = 'https://chenyiheng162-byte.github.io/tearoff/'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const F = join(ROOT, 'video/frames')
rmSync(F, { recursive: true, force: true }); mkdirSync(F, { recursive: true })
const log = {}
const W = 512, H = 320, BAR = 68 // 1280x800 at 2.5x: page text stays readable in a small player
const CAPTION = `#caption{position:fixed;left:0;right:0;bottom:0;height:${BAR}px;display:flex;align-items:center;justify-content:center;background:#141310;color:#fff;font:600 17px/1.3 system-ui;padding:0 16px;text-align:center;text-wrap:balance;white-space:pre-line;z-index:9}`
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--mute-audio'] })
const frames = []
try {
  const page = await browser.newPage()
  await page.setViewport({ width: W, height: H, deviceScaleFactor: 2.5 })
  await page.goto(URL_, { waitUntil: 'networkidle2', timeout: 90000 })
  await page.waitForSelector('body[data-ready]', { timeout: 60000 })
  const addBar = () => page.addStyleTag({ content: `html{overflow:hidden}body{height:${H - BAR}px;overflow:auto}${CAPTION}.flash{outline:3px solid #b8860b;outline-offset:2px}` })
  await addBar()
  const shot = async (text, secs) => {
    await page.evaluate((t) => {
      const c = document.getElementById('caption') ?? document.documentElement.appendChild(Object.assign(document.createElement('div'), { id: 'caption' }))
      c.textContent = t
    }, text)
    await sleep(120)
    const file = `${F}/${String(frames.length).padStart(3, '0')}.png`
    await page.screenshot({ path: file })
    frames.push({ file, secs, text })
  }
  const at = (sel, block = 'start', dy = 0) => page.evaluate((s, b, d) => {
    document.querySelectorAll('.flash').forEach((e) => e.classList.remove('flash'))
    const n = document.querySelector(s); n.scrollIntoView({ behavior: 'instant', block: b }); document.body.scrollTop += d
  }, sel, block, dy)
  const flash = (sel) => page.evaluate((s) => document.querySelectorAll(s).forEach((e) => e.classList.add('flash')), sel)

  // 1. problem
  await shot('You paid a team expense in private Zcash. To get repaid, how do you prove it?', 3.5)
  await shot('A screenshot is easy to fake. A viewing key shows everything. Tearoff shows ONE payment.', 4.5)
  // 2. whole flow
  await flash('#tour')
  await shot('Live page, public testnets, no wallet.\nPress "Replay the whole flow".', 2.5)
  const steps = (n) => page.waitForFunction((k) => document.querySelectorAll('#steps li').length >= k, { timeout: 150000 }, n)
  await page.click('#tour')
  await steps(1)
  await at('#tour')
  await shot('Contributor: a throwaway demo viewing key becomes a receipt for ONE payment.', 2.5)
  await steps(3)
  await at('#steps li:nth-child(2)')
  await shot('Treasurer: the receipt opens amount, merchant and memo. Zcash is checked too.', 4.5)
  await page.waitForSelector('#steps[data-done]', { timeout: 150000 })
  log.steps = await page.$$eval('#steps li', (l) => l.map((e) => `${e.className}|${e.textContent}`))
  log.mode = await page.$eval('#mode', (e) => e.textContent)
  if (log.steps.length !== 6 || log.steps.some((s) => s.startsWith('bad') || s.includes('not cross-checked'))) throw new Error('tour not clean: ' + log.steps.join('\n'))
  await at('#steps li:nth-child(4)')
  await shot('Already paid once, a second claim refused, a changed key rejected.', 3.5)
  await at('#payResult'); await flash('#payResult dl')
  if (!(await page.$eval('#recordMatch', (e) => e.textContent)).startsWith('yes')) throw new Error('record')
  await shot('The one real payout, on BSC testnet. Our deploy script sent it earlier; the page reads it back.', 5)
  // 3. second source and proof of work
  await at('#checks li:nth-last-child(6)')
  log.checks = await page.$$eval('#checks li', (l) => l.map((e) => `${e.className}|${e.innerText.replace(/\n/g, ' :: ')}`))
  const idx = async (re) => {
    const i = log.checks.findIndex((c) => re.test(c.split('|')[1]))
    if (i < 0) throw new Error('row ' + re)
    return `#checks li:nth-child(${i + 1})`
  }
  const second = await idx(/^Second source/i), work = await idx(/^Proof of work/i)
  await at(second, 'start', -8); await flash(second)
  await shot('Before paying, a second operator\'s full node must report the same block.', 4.5)
  await at(work, 'center'); await flash(work)
  await shot('Your browser checks the block\'s proof of work itself, and asks for 10 confirmations.', 4.5)
  // 4. seen / not handed over
  await at('#seen', 'center')
  await shot('The treasurer learns this one payment. Not your balance, not your history.', 4)
  // 5. second claim
  await at('#again', 'center')
  await page.click('#again')
  await page.waitForFunction(() => /Second claim:|could not/.test(document.querySelector('#againResult').textContent), { timeout: 60000 })
  log.again = await page.$eval('#againResult', (e) => e.textContent)
  if (!log.again.includes('AlreadyClaimed')) throw new Error(log.again)
  await at('#againResult', 'center'); await flash('#againResult')
  await shot('Claim it twice? The public pool contract refuses. (Dry run: nothing is sent.)', 4.5)
  // 6. change one character
  await at('#flip', 'center'); await flash('#flip')
  await shot('Now change ONE character of the receipt\'s key.', 2.5)
  await page.click('#flip')
  await page.waitForSelector('#checks li.bad', { timeout: 60000 })
  log.flip = await page.$eval('#checks li.bad', (e) => e.innerText)
  await at('#flip', 'start')
  await flash('#checks li.bad')
  await shot('Nothing opens. The receipt is rejected.', 3.5)
  // 7. batch of three
  await page.evaluate(() => { document.querySelector('#batchBox').open = true })
  await at('#batchBox')
  await flash('#batchExample')
  await shot('Month end: check many receipts at once. Here: one good, one repeat, one broken.', 3)
  await page.click('#batchExample')
  await page.waitForSelector('#batchCsv:not([hidden])', { timeout: 90000 })
  log.batch = await page.$eval('#batchSummary', (e) => e.textContent)
  log.batchRows = await page.$$eval('#batchList li', (l) => l.map((e) => e.innerText.replace(/\n/g, ' :: ')))
  await at('#batchSummary')
  await shot('Each receipt is checked on its own. A repeated payment counts once.', 3)
  await at('#batchList li:nth-child(2)')
  await shot('A broken one is rejected. The list exports to CSV.', 2.5)
  // 8. check it yourself: the page's own two commands, really run now
  await page.click('#example')
  await page.waitForSelector('#handCheck:not([hidden])', { timeout: 90000 })
  await page.evaluate(() => { document.querySelector('#handCheck').open = true })
  await at('#handCheck')
  await shot('"Check it yourself, without this page": the values, and two curl commands.', 4)
  const cmds = (await page.$eval('#handCmds', (e) => e.textContent)).split('\n\n')
  const facts = await page.$$eval('#handFacts dd', (l) => l.map((e) => e.textContent))
  if (cmds.length !== 2 || !cmds.every((c) => c.startsWith('curl -s https://zcash-testnet.gateway.tatum.io -H '))) throw new Error('unexpected commands')
  const want = [facts[2], facts[4], facts[5], facts[6]]
  const outs = []
  for (const c of cmds) {
    let out = ''
    for (let n = 0; n < 4 && !out; n++) {
      try { out = execFileSync('/bin/sh', ['-c', c], { encoding: 'utf8', timeout: 40000 }).trim() } catch { out = '' }
      if (!out) await sleep(65000)
    }
    if (!out) throw new Error('curl gave nothing')
    outs.push(out)
    await sleep(2000)
  }
  log.cmds = cmds; log.outs = outs; log.facts = facts; log.ranAt = new Date().toISOString()
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  const mark = (s) => want.reduce((t, w) => t.split(w).join(`<mark>${w}</mark>`), esc(s))
  const term = async (i, note, secs) => {
    const c = cmds[i].replace(' -H ', ' \\\n  -H ').replace(' -d ', ' \\\n  -d ').replace(' | grep', ' \\\n  | grep')
    await page.setContent(`<style>body{margin:0;background:#1b1a17;color:#eee8d8;font:10.1px/1.6 Menlo,monospace;width:${W}px;height:${H - BAR}px;overflow:hidden}div{padding:8px}pre{margin:0;white-space:pre-wrap;word-break:break-all;font:inherit}.c{color:#e8c25a}mark{background:#1d7a46;color:#fff}${CAPTION}</style><div><pre class=c>$ ${esc(c)}</pre><pre>${mark(outs[i])}</pre></div>`)
    await shot(note, secs)
    const over = await page.evaluate(() => document.querySelector('div').offsetHeight)
    log['termHeight' + i] = over
  }
  await term(0, 'Real output, run for this video. Green = same value as on the page.', 5)
  await term(1, 'Second command: the node\'s own commitments and ephemeral keys for this payment.', 5)
  // 9. limits
  await page.goto(URL_, { waitUntil: 'networkidle2', timeout: 90000 })
  await page.waitForSelector('body[data-ready]', { timeout: 60000 })
  await addBar()
  await at('header .fine:last-of-type', 'center'); await flash('header > p.fine')
  await shot('Limits: the BNB contract cannot verify Zcash. The treasurer does the check.', 3.5)
  await page.waitForFunction(() => document.querySelector('#poolAddr').textContent.startsWith('0x'))
  await at('#poolAddr', 'center'); await page.evaluate(() => document.querySelector('#poolAddr').parentElement.classList.add('flash'))
  await shot('Testnet only. On BNB Chain, the payee and token amount are public.', 3)
  await at('#noirStatus', 'center'); await flash('#noirStatus')
  await shot('Paying through the Noir Wallet extension is not tested yet.', 3)
  await page.evaluate(() => { document.body.scrollTop = 0; document.querySelectorAll('.flash').forEach((e) => e.classList.remove('flash')) })
  await shot('Tearoff: get repaid for one payment.\nTry it, no wallet. Built with AI assistance.', 3.5)
} finally {
  await browser.close()
}
writeFileSync(`${F}/log.json`, JSON.stringify(log, null, 1))
writeFileSync(`${F}/list.txt`, frames.map((f) => `file '${f.file}'\nduration ${f.secs}`).join('\n') + `\nfile '${frames.at(-1).file}'\n`)
const total = frames.reduce((a, f) => a + f.secs, 0)
const out = join(ROOT, 'video/tearoff-demo.mp4')
execFileSync(ffmpeg.path, ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', `${F}/list.txt`, '-t', String(total),
  '-vf', 'fps=25,scale=1280:800:flags=lanczos,format=yuv420p', '-c:v', 'libx264', '-crf', '21', '-threads', '2', '-movflags', '+faststart', '-map_metadata', '-1', '-an', out])
console.log('total seconds', total, out)
