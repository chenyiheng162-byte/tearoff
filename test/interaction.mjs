// Interaction rules that must hold whatever the servers do. Headless Chrome, no network: lightwalletd, the
// Zcash full node and BNB Chain are answered from fixtures, and the test moves the BNB state between clicks.
//   npm run test:interaction     (set CHROME outside macOS)
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import puppeteer from 'puppeteer-core'
import { toFunctionSelector } from 'viem'
import { serve } from '../scripts/serve.mjs'
import { CHROME } from '../scripts/testnet/session.mjs'
import { noirMock } from './noir-mock.mjs'

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url)))
const fx = read('../fixtures/payment.json')
const saved = read('../fixtures/onchain.json')
const config = read('../web/config.json')
const deployment = read('../web/deployment.testnet.json')
const BACKSTOP = '0x1111111111111111111111111111111111111111'
const CLAIMED = toFunctionSelector('claimed(bytes32)')
const CLAIMS = toFunctionSelector('claims(bytes32)')
const RECORD_COUNT = toFunctionSelector('recordCount()')
const RECORDS = toFunctionSelector('records(uint256)')
const ATTESTATION = toFunctionSelector('getAttestation(bytes32)')
const BALANCE = toFunctionSelector('balanceOf(address)')
const word = (v) => BigInt(v).toString(16).padStart(64, '0')

const varint = (n) => { const out = []; for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128); return [...out, n] }
const frame = (message) => { const b = Buffer.alloc(5 + message.length); b.writeUInt32BE(message.length, 1); Buffer.from(message).copy(b, 5); return b }
const raw = Buffer.from(fx.raw, 'hex')
const lightwalletd = {
  GetTransaction: Buffer.from([0x0a, ...varint(raw.length), ...raw, 0x10, ...varint(fx.height)]),
  GetLatestBlock: Buffer.from([0x08, ...varint(fx.height + 20)]),
  GetBlock: Buffer.from(saved.compactBlock, 'hex'),
}

let browser, web
before(async () => {
  web = await serve(4192)
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--mute-audio', ...(process.env.CI ? ['--no-sandbox'] : [])] })
})
after(async () => { await browser?.close(); web?.stop() })

/** A page with fixture servers. page.claimed / page.claimState are what BNB Chain answers; page.hold holds lightwalletd. */
async function open({ backstop = false } = {}) {
  const page = await (await browser.createBrowserContext()).newPage()
  page.held = []
  page.errors = []
  page.claimed = `0x${word(0)}`
  page.claimState = 0
  page.on('pageerror', (e) => page.errors.push(e.message))
  await page.setRequestInterception(true)
  page.on('request', (req) => {
    const url = req.url()
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
    const json = (body, status = 200) => req.respond({ status, headers, contentType: 'application/json', body: JSON.stringify(body) })
    if (page.missing && url === new URL(page.missing, web.url).href) return void json({}, 404)
    if (page.failing && url === new URL(page.failing, web.url).href) return void json({}, 503)
    if (page.holdPractice && url.endsWith('/practice.json')) {
      return void page.held.push(() => req.respond({ status: 404, headers, body: 'not found' }))
    }
    if (backstop && url.endsWith('/deployment.testnet.json')) {
      return void json({ ...deployment, backstop: { address: BACKSTOP, objectionPeriod: 604800 } })
    }
    if (url.startsWith(web.url)) return void req.continue()
    if (req.method() === 'OPTIONS') return void req.respond({ status: 204, headers })
    if (url.startsWith(config.lightwalletd)) {
      if (page.failLightwalletd) return void req.abort()
      const method = url.split('/').at(-1)
      const answer = () => req.respond({ status: 200, headers, contentType: 'application/grpc-web+proto', body: frame(lightwalletd[method]) })
      return void (page.hold && method === 'GetTransaction' ? page.held.push(answer) : answer())
    }
    if (url.startsWith(config.fullNode)) {
      if (page.failFullNode) return void req.abort()
      const { method } = JSON.parse(req.postData())
      const { hash, confirmations, txids, header } = saved.node
      return void json({ result: method === 'getblock' ? { hash, confirmations, tx: txids } : header })
    }
    if ([config.rpc, ...config.rpcFallbacks].some((u) => url.startsWith(u))) {
      const { id, method, params } = JSON.parse(req.postData())
      let result = `0x${word(0)}`
      if (method === 'eth_chainId') result = '0x61'
      else if (method === 'eth_blockNumber') result = '0x1'
      else if (method === 'eth_getBlockByNumber') result = { number: '0x1', timestamp: '0x1', hash: `0x${word(1)}`, parentHash: `0x${word(0)}`, transactions: [] }
      else if (method === 'eth_call') {
        const { to, data } = params[0]
        // A node that ignores the lent bytecode finds no code at that address and answers with nothing.
        if (page.noCodeAt && to?.toLowerCase() === page.noCodeAt) result = '0x'
        else if (data.startsWith(RECORD_COUNT)) result = `0x${word(page.ledgerCount ?? 0)}`
        else if (data.startsWith(RECORDS)) result = `0x${word(BigInt(`0x${data.slice(10)}`) + 1n)}`
        else if (data.startsWith(ATTESTATION)) {
          const inner = [word(1), word(0xbe01n), word(400000), word(2)].join('')
          result = `0x${[word(32), word(1), word(2), word(1700000000), word(0), word(0), word(0), word(0xbe01n), word(0xbe01n), word(0), word(320), word(128)].join('')}${inner}`
        } else if (data.startsWith(BALANCE)) result = `0x${word(500000000)}`
        else if (data.startsWith(CLAIMED)) result = page.claimed
        else if (to?.toLowerCase() === BACKSTOP && data.startsWith(CLAIMS)) {
          if (page.failClaim) return void json({ jsonrpc: '2.0', id, error: { code: -32000, message: 'claims unavailable' } })
          // (payee, payableAt, state, amount)
          result = `0x${word(0xbe01n)}${word(4102444800)}${word(page.claimState)}${word(400000)}`
        }
      }
      return void json({ jsonrpc: '2.0', id, result })
    }
    req.abort()
  })
  await page.goto(web.url)
  await page.waitForSelector('body[data-ready]')
  return page
}
const type = (page, id, value) => page.$eval(id, (box, v) => { box.value = v; box.dispatchEvent(new Event('input', { bubbles: true })) }, value)
const text = (page, id) => page.$eval(id, (n) => n.textContent)
const waitText = (page, id, re) => page.waitForFunction((i, source) => new RegExp(source).test(document.querySelector(i).textContent), { timeout: 30000 }, id, re.source)
async function openExample(page) {
  await type(page, '#receipt', fx.receipt)
  await page.click('#open')
  await page.waitForSelector('#pay:not([disabled])', { timeout: 30000 })
}

test('a failed Reimburse re-reads the chain: already paid stays off, still open comes back', async () => {
  const page = await open()
  await openExample(page)
  // No wallet in this browser, so the payment fails before anything is sent. Nothing has been paid: retry is fine.
  await page.click('#pay')
  await waitText(page, '#payResult', /Refused:/)
  await page.waitForSelector('#pay:not([disabled])', { timeout: 30000 })
  assert.match(await text(page, '#pay'), /^Reimburse 0\.4 tUSD/)
  // Now someone else pays it. The next failure must end in the terminal state, not a live button.
  page.claimed = `0x${word(1)}`
  await page.click('#pay')
  await waitText(page, '#payResult', /already been paid, so Reimburse stays off/)
  assert.equal(await page.$eval('#pay', (n) => n.disabled), true)
  assert.equal(await text(page, '#pay'), 'Already reimbursed')
  assert.deepEqual(page.errors, [])
})

test('a failed backstop send re-reads the claim before its button can be pressed again', async () => {
  const page = await open({ backstop: true })
  await openExample(page)
  await page.waitForFunction(() => !document.getElementById('backstopOpen').hidden, { timeout: 30000 })
  // The backstop pays it in the meantime; opening a claim now fails (no wallet here) and must not revive.
  page.claimState = 3
  await page.click('#openClaim')
  await waitText(page, '#backstopResult', /Refused:/)
  await page.waitForFunction(() => document.getElementById('backstopOpen').hidden, { timeout: 30000 })
  assert.equal(await page.$eval('#openClaim', (n) => n.disabled), true)
  assert.equal(await text(page, '#pay'), 'Already paid through the backstop')
  assert.equal(await page.$eval('#pay', (n) => n.disabled), true)
  assert.deepEqual(page.errors, [])
})

test('flip refuses trailing junk instead of flipping it, and upper-case receipts are named', async () => {
  const page = await open()
  await type(page, '#receipt', `${fx.receipt}xyz`)
  await page.click('#flip')
  await waitText(page, '#checks', /nothing before or after/)
  assert.equal(await page.$eval('#receipt', (n) => n.value), `${fx.receipt}xyz`)
  await type(page, '#receipt', fx.receipt.toUpperCase())
  await page.click('#open')
  await waitText(page, '#checks', /lower-case/)
  assert.deepEqual(page.errors, [])
})

test('the tour locks the other buttons and inputs until it is done', async () => {
  const page = await open()
  await type(page, '#batch', fx.receipt)
  await page.$eval('#batchCheck', (b) => b.click())
  await page.waitForSelector('#batchList button')
  page.hold = true
  await page.click('#tour')
  for (let i = 0; !page.held.length; i++) {
    assert.ok(i < 200, 'the tour never asked for the transaction')
    await new Promise((r) => setTimeout(r, 50))
  }
  const locked = await page.evaluate(() => ['example', 'flip', 'open', 'pay', 'batchCheck', 'contractCheck',
    'practice', 'tear', 'noir', 'receipt', 'payee', 'batch'].map((id) => document.getElementById(id).disabled))
  assert.deepEqual(locked, Array(12).fill(true))
  assert.match(await text(page, '#tour'), /Replaying/)
  // Pressing them anyway changes nothing: the receipt box still holds what the tour put there.
  await page.evaluate(() => { document.getElementById('flip').click(); document.getElementById('example').click() })
  await page.$eval('#batchList button', (b) => b.click())
  assert.equal(await page.$eval('#receipt', (n) => n.value), '')
  page.hold = false
  page.held.splice(0).forEach((f) => f())
  await page.waitForSelector('#steps[data-done]', { timeout: 30000 })
  assert.match(await text(page, '#steps'), /Treasurer: that receipt opens 0\.01 TAZ/)
  assert.match(await text(page, '#steps'), /not reimbursed yet; the Reimburse button under step 2 is live/)
  assert.doesNotMatch(await text(page, '#steps'), /Stopped:/)
  const free = await page.evaluate(() => ['example', 'flip', 'open', 'batchCheck', 'contractCheck',
    'practice', 'tear', 'receipt', 'payee'].map((id) => document.getElementById(id).disabled))
  assert.deepEqual(free, Array(9).fill(false))
  assert.equal(await text(page, '#tour'), 'Replay the whole flow (no wallet)')
  assert.equal(await page.$eval('#pay', (n) => n.disabled), false)
  assert.deepEqual(page.errors, [])
})

test('step 1 names the merchant, the rate, the cap and the expected reimbursement, and checks the payee', async () => {
  const page = await open()
  assert.equal(await text(page, '#merchantName'), 'Test hosting co. (demo merchant)')
  assert.match(await text(page, '#rate'), /40 tUSD per ZEC.*cap: 100 tUSD.*at most 2\.5 TAZ/)
  assert.match(await text(page, '#expected'), /Paying 0\.01 TAZ should be reimbursed as 0\.4 tUSD/)
  await type(page, '#amount', '3')
  assert.match(await text(page, '#expected'), /over the pool cap of 100 tUSD/)
  await type(page, '#amount', '0.01')
  const payee = '0xbe01f582229d381d6b9aade5ec4a0df64715eebd'
  await type(page, '#payee', payee)
  assert.match(await text(page, '#payeeCheck'), /no EIP-55 checksum.*Reimbursement will go to 0xbe01/)
  assert.match(await text(page, '#memo'), /^tearoff1:97:/)
  assert.match(await text(page, '#expected'), /0\.4 tUSD to 0xbe01/)
  // One letter's case changed from the checksummed form: the checksum no longer matches.
  await type(page, '#payee', '0xBe01f582229D381d6B9aADe5eC4a0df64715EeBD')
  assert.match(await text(page, '#payeeCheck'), /checksum in this address does not match/)
  await type(page, '#payee', '0xe7890Ed408b73A34518b813704dAccB866eC122f')
  assert.match(await text(page, '#payeeCheck'), /EIP-55 checksum ok\. Reimbursement will go to 0xe789/)
  assert.deepEqual(page.errors, [])
})

test('a dead lightwalletd is named as a server problem, not a rejected receipt', async () => {
  const page = await open()
  page.failLightwalletd = true
  await type(page, '#receipt', fx.receipt)
  await page.click('#open')
  await waitText(page, '#checks', /Could not check just now/)
  assert.match(await text(page, '#checks'), /lightwalletd.*could not be reached.*wait a minute/)
  assert.deepEqual(page.errors, [])
})

test('the tour says not cross-checked when the full node is silent, instead of stopping', async () => {
  const page = await open()
  page.failFullNode = true
  await page.click('#tour')
  await page.waitForSelector('#steps[data-done]', { timeout: 30000 })
  const steps = await text(page, '#steps')
  assert.match(steps, /not cross-checked/)
  assert.match(steps, /could not be checked just now, because a server did not answer/)
  assert.doesNotMatch(steps, /Stopped:/)
  assert.deepEqual(page.errors, [])
})

test('the ledger says when only the most recent five are listed', async () => {
  const page = await open()
  page.ledgerCount = 7
  await page.reload()
  await page.waitForSelector('body[data-ready]')
  await waitText(page, '#ledgerHead', /7 reimbursement.*most recent 5 are listed below/)
  assert.equal(await page.$$eval('#ledger li', (rows) => rows.length), 5)
  assert.deepEqual(page.errors, [])
})

test('starting the practice copy locks the other controls until it settles', async () => {
  const page = await open()
  page.holdPractice = true
  await page.click('#practice')
  for (let i = 0; !page.held.length; i++) {
    assert.ok(i < 200, 'the practice copy never asked for its setup')
    await new Promise((r) => setTimeout(r, 50))
  }
  const locked = await page.evaluate(() => ['tour', 'example', 'flip', 'open', 'receipt', 'tear']
    .map((id) => document.getElementById(id).disabled))
  assert.deepEqual(locked, Array(6).fill(true))
  page.holdPractice = false
  page.held.splice(0).forEach((f) => f())
  await waitText(page, '#practiceStatus', /Could not start/)
  const free = await page.evaluate(() => ['tour', 'example', 'flip', 'open', 'receipt', 'tear']
    .map((id) => document.getElementById(id).disabled))
  assert.deepEqual(free, Array(6).fill(false))
  assert.deepEqual(page.errors, [])
})

test('the batch and tour agree on a backstop payout, and a failed lookup never counts as due', async () => {
  const page = await open({ backstop: true })
  page.claimState = 3 // paid
  await type(page, '#batch', fx.receipt)
  await page.$eval('#batchCheck', (b) => b.click())
  await page.waitForSelector('#batchList li')
  assert.match(await text(page, '#batchSummary'), /Still to reimburse: 0 tUSD \(0\)\. Already reimbursed: 1/)
  assert.match(await text(page, '#batchList li'), /already reimbursed.*paid through the backstop/)
  const csv = await page.$eval('#batchCsv', (a) => decodeURIComponent(a.href))
  assert.match(csv, /"reimbursed","paid through the backstop"/)
  await page.click('#tour')
  await page.waitForSelector('#steps[data-done]')
  assert.match(await text(page, '#steps'), /already paid through the backstop/)
  assert.doesNotMatch(await text(page, '#steps'), /not reimbursed yet/)
  assert.equal(await page.$eval('#pay', (b) => b.disabled), true)

  page.failClaim = true
  await page.$eval('#batchCheck', (b) => b.click())
  await page.waitForSelector('#batchList li.unchecked')
  assert.match(await text(page, '#batchSummary'), /Still to reimburse: 0 tUSD \(0\).*1 not checked/)
  assert.match(await text(page, '#batchList li'), /backstop could not be read/)
  assert.deepEqual(page.errors, [])
})

test('a tour without a backstop answer leaves reimbursement disabled', async () => {
  const page = await open({ backstop: true })
  page.failClaim = true
  await page.click('#tour')
  await page.waitForSelector('#steps[data-done]')
  assert.match(await text(page, '#steps'), /could not be checked just now/)
  assert.doesNotMatch(await text(page, '#steps'), /not reimbursed yet/)
  assert.equal(await page.$eval('#pay', (b) => b.disabled), true)
  assert.deepEqual(page.errors, [])
})

test('Noir only receives positive, precise and reimbursable amounts with a nonzero payee', async () => {
  const page = await open()
  await page.evaluate(noirMock, { txid: 'ab'.repeat(32) })
  await type(page, '#payee', `0x${'0'.repeat(40)}`)
  await page.click('#noir')
  assert.match(await text(page, '#payeeCheck'), /zero address/)
  await type(page, '#payee', deployment.pool)
  for (const value of ['', '0', '1,5', '-1', '1e-2', '0.123456789']) {
    await type(page, '#amount', value)
    await page.click('#noir')
    assert.match(await text(page, '#expected'), /at most 8 decimals/)
    assert.match(await text(page, '#noirStatus'), /Enter the amount in TAZ first/)
  }
  await type(page, '#amount', '0.00000001')
  await page.click('#noir')
  assert.match(await text(page, '#expected'), /too small/)
  await type(page, '#amount', '3')
  await page.click('#noir')
  assert.match(await text(page, '#expected'), /over the pool cap.*cannot be reimbursed at all/)
  assert.deepEqual(await page.evaluate(() => window.noirCalls), [])
  await type(page, '#amount', '2.5')
  assert.match(await text(page, '#expected'), /as 100 tUSD/)
  assert.deepEqual(page.errors, [])
})

test('a pending Noir payment uses the original amount and payee exactly once', async () => {
  const page = await open()
  await page.evaluate(noirMock, { txid: 'ab'.repeat(32), payee: deployment.treasurer })
  await page.evaluate(() => {
    const { request } = window.noirwallet.zcash
    window.noirwallet.zcash.request = async (call) => {
      if (call.method === 'zcash_getAccounts') await new Promise((r) => { window.answer = r })
      return request(call)
    }
  })
  await type(page, '#payee', deployment.pool)
  await page.click('#noir')
  await page.waitForFunction(() => window.answer)
  const locks = () => page.evaluate(() => ['amount', 'payee', 'noir', 'noirPayee'].map((id) => {
    const field = document.getElementById(id)
    return field.disabled || field.readOnly === true
  }))
  assert.deepEqual(await locks(), Array(4).fill(true))
  await page.click('#noir')
  await page.click('#noirPayee')
  assert.equal(await page.$eval('#payee', (n) => n.value), deployment.pool)
  await page.$eval('#amount', (n) => { n.value = '2' })
  await page.evaluate(() => window.answer())
  await waitText(page, '#noirStatus', /Broadcast (ab){32}\. Next/)
  const sent = (await page.evaluate(() => window.noirSent)).flat()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].amount, '0.01')
  assert.ok(sent[0].memo.endsWith(deployment.pool))
  assert.deepEqual(await locks(), Array(4).fill(false))
  assert.deepEqual(page.errors, [])
})

test('a pending address lookup blocks a payment and a second lookup, even if declined', async () => {
  const page = await open()
  await page.evaluate(noirMock, { txid: 'ab'.repeat(32) })
  await page.evaluate(() => {
    window.noirwallet.ethereum.request = () => new Promise((_, reject) => {
      window.noirCalls.push('lookup')
      window.decline = () => reject(new Error('Declined'))
    })
  })
  await type(page, '#payee', deployment.pool)
  await page.click('#noirPayee')
  await page.click('#noir')
  await page.click('#noirPayee')
  await page.evaluate(() => window.decline())
  await waitText(page, '#noirStatus', /Declined/)
  assert.deepEqual(await page.evaluate(() => window.noirCalls), ['lookup'])
  assert.equal(await page.$eval('#payee', (n) => n.readOnly), false)
  await page.click('#noir')
  await waitText(page, '#noirStatus', /Broadcast (ab){32}\. Next/)
  assert.deepEqual(page.errors, [])
})

test('a missing example leaves manual checks usable and gives a next step', async () => {
  const page = await open()
  page.missing = 'example.json'
  await page.reload()
  await page.waitForSelector('body[data-ready]')
  for (const id of ['hero', 'batchExample', 'exampleKey']) {
    assert.equal(await page.$eval(`#${id}`, (n) => n.hidden), true)
  }
  assert.match(await text(page, '#mode'), /example.*reload/i)
  await page.click('#contractCheck')
  await waitText(page, '#backstopResult', /Paste a receipt/)
  await openExample(page)
  assert.deepEqual(page.errors, [])
})

test('a pool address file that cannot be read is not reported as "no pool deployed"', async () => {
  const page = await open()
  page.failing = 'deployment.testnet.json'
  await page.reload()
  await waitText(page, '#mode', /Could not start/)
  const message = await text(page, '#mode')
  assert.match(message, /deployment\.testnet\.json.*[Rr]eload/)
  assert.doesNotMatch(message, /not deployed/)
  assert.equal(await page.$eval('main', (n) => n.inert), true)
  assert.deepEqual(page.errors, [])
})

test('an empty answer to the contract check is not reported as a refused payment', async () => {
  const page = await open()
  page.noCodeAt = read('../web/lent.json').address.toLowerCase()
  await page.click('#contractCheck')
  await waitText(page, '#backstopResult', /could not be asked|Not accepted/)
  const said = await text(page, '#backstopResult')
  assert.match(said, /could not be asked just now.*says nothing about the payment/)
  assert.doesNotMatch(said, /Not accepted/)
  assert.deepEqual(page.errors, [])
})

test('when a required asset is missing, name it and explain how to retry', async () => {
  const page = await open()
  for (const file of ['config.json', 'tearoff.wasm']) {
    page.missing = file
    await page.reload()
    await waitText(page, '#mode', /Could not start/)
    const message = await text(page, '#mode')
    assert.ok(message.includes(file))
    assert.match(message, /[Rr]eload/)
    assert.doesNotMatch(message, /null|undefined/)
    assert.equal(await page.$eval('main', (n) => n.inert), true)
  }
  assert.deepEqual(page.errors, [])
})
