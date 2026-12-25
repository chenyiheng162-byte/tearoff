// Writes web/practice.json: the creation transactions of the token, pool, verifier and backstop, for the practice chain
// that runs in a visitor's browser. Made offline from contracts/. Rebuild it whenever a contract or the merchant list changes.
//   npm run build:practice
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { encodeDeployData, encodeFunctionData, encodePacked, getContractAddress, keccak256, parseUnits } from 'viem'
import { BAS, MAX_PER_CLAIM, ROOT, SCHEMA, TESTNET_MAX_TARGET, TOKENS_PER_ZEC, compile, compileBackstop, tableParts } from './chain.mjs'
import { receiverPoints } from './pallas.mjs'

export function practiceSetup({ objectionPeriod = 7 * 86400 } = {}) {
  const { demoTreasurer: treasurer, merchants } = JSON.parse(readFileSync(join(ROOT, 'web/config.json'), 'utf8'))
  const { pool, token } = compile()
  const { verifier, backstop } = compileBackstop()
  const transactions = []
  const create = (label, data) => {
    const address = getContractAddress({ from: treasurer, nonce: BigInt(transactions.length) })
    transactions.push({ label, data })
    return address
  }
  const mint = (label, to, tusd) => transactions.push({ label, to: tokenAt, data: encodeFunctionData({ abi: token.abi, functionName: 'mint', args: [to, parseUnits(tusd, 6)] }) })
  const schema = keccak256(encodePacked(['string', 'address', 'bool'], [SCHEMA, `0x${'0'.repeat(40)}`, false]))
  const tokenAt = create('token', token.bytecode)
  const poolAt = create('pool', encodeDeployData({ ...pool, args: [tokenAt, BAS, schema, TOKENS_PER_ZEC, MAX_PER_CLAIM] }))
  mint('fund the pool', poolAt, '500')
  const parts = tableParts().map((data, i) => create(`table ${i}`, data))
  const verifierAt = create('verifier', encodeDeployData({ ...verifier, args: parts }))
  const address = create('backstop', encodeDeployData({ ...backstop, args: [verifierAt, poolAt, TESTNET_MAX_TARGET, BigInt(objectionPeriod), merchants.map((m) => receiverPoints(m.receiver))] }))
  mint('fund the backstop', address, '200')
  return { transactions, deployment: { chainId: 97, pool: poolAt, token: tokenAt, bas: BAS, schema, tokensPerZec: String(TOKENS_PER_ZEC), maxPerClaim: String(MAX_PER_CLAIM),
    treasurer, backstop: { address, verifier: verifierAt, objectionPeriod } } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  writeFileSync(join(ROOT, 'web/practice.json'), JSON.stringify(practiceSetup()) + '\n')
  console.log('web/practice.json written')
}
