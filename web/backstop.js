// The contributor's way out when a treasurer does not answer: turns a receipt and public Zcash data into
// the arguments of TearoffBackstop. The contract re-checks every byte, so nothing here has to be trusted.
import { parseAbi } from 'viem'
import { blake2b } from '@noble/hashes/blake2b'
import { bytesToHex, hexToBytes } from './lightwalletd.js'

const PROOF = '(bytes header,bytes32[] branch,uint256 position,bytes20 txHead,bytes32 transparentDigest,bytes32 saplingDigest,bytes32 orchardDigest,bytes actions,bytes9 tail,uint256 output,bytes32 ock)'
const PAYMENT = '(bytes32 blockHash,uint256 blockTime,bytes32 txid,uint64 zatoshi,bytes memo)'
export const BACKSTOP_ABI = parseAbi([
  `function check(${PROOF} proof, uint256 merchant) view returns (bytes32 claimKey, address payee, uint256 amount, ${PAYMENT} payment)`,
  `function open(${PROOF} proof, uint256 merchant) returns (bytes32 claimKey)`,
  'function object(bytes32 claimKey, string reason)',
  'function pay(bytes32 claimKey)',
  'function withdraw(uint256 amount)',
  'function claims(bytes32 claimKey) view returns (address payee, uint64 payableAt, uint8 state, uint256 amount)',
  'function merchants(uint256 index) view returns (bytes11 d, uint256 pkX, uint256 pkY, uint256 gX, uint256 gY)',
  'function objectionPeriod() view returns (uint256)',
  'function reserved() view returns (uint256)',
  'event Opened(bytes32 indexed claimKey, address indexed payee, uint256 amount, uint256 payableAt, bytes32 txid)',
  'event Objected(bytes32 indexed claimKey, string reason)',
  'event Paid(bytes32 indexed claimKey, address indexed payee, uint256 amount)',
  'event Released(bytes32 indexed claimKey)',
  ...['NotTreasurer', 'BadMemo', 'AlreadyClaimed', 'AlreadyOpened', 'BadAmount', 'NotFunded', 'NotWaiting', 'TooEarly', 'TransferFailed',
    'BadHeader', 'NotEnoughWork', 'BadEquihash', 'NotInBlock', 'BadTransaction', 'KeyDoesNotOpen', 'OtherReceiver', 'CommitmentMismatch', 'PrecompileFailed',
  ].map((e) => `error ${e}()`),
])
export const STATES = ['none', 'waiting', 'objected', 'paid']

const ACTION = 820
const digest = (personalization, data = new Uint8Array()) =>
  `0x${bytesToHex(blake2b(data, { dkLen: 32, personalization: new TextEncoder().encode(personalization) }))}`

/** Splits a version 6 transaction that has only an Ironwood bundle, which is what a shielded payment is. */
export function splitTransaction(raw) {
  const b = hexToBytes(raw)
  if (bytesToHex(b.slice(0, 8)) !== '0600008098b684d8') throw new Error('only version 6 Zcash transactions can be checked on BNB Chain')
  // Empty lists for: transparent inputs, transparent outputs, Sapling spends, Sapling outputs, Orchard actions.
  if (b.slice(20, 25).some((n) => n !== 0)) throw new Error('only payments made entirely from the Ironwood pool can be checked on BNB Chain')
  const n = b[25]
  const end = 26 + n * ACTION
  if (!n || n >= 0xfd || b.length < end + 9) throw new Error('this transaction has no Ironwood outputs')
  return { txHead: b.slice(0, 20), actions: b.slice(26, end), tail: b.slice(end, end + 9) }
}

const sha256d = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', await crypto.subtle.digest('SHA-256', bytes)))

/** Merkle siblings of one transaction, bottom up, in hashing byte order. */
export async function merkleBranch(txids, position) {
  let level = txids.map((id) => hexToBytes(id).reverse())
  const branch = []
  for (let at = position; level.length > 1; at >>= 1) {
    branch.push(`0x${bytesToHex(level[at ^ 1] ?? level[at])}`)
    const next = []
    for (let i = 0; i < level.length; i += 2) next.push(await sha256d(Uint8Array.from([...level[i], ...(level[i + 1] ?? level[i])])))
    level = next
  }
  return branch
}

/** The `proof` argument. `node` is the full node's view of the block: its txid list and raw header. */
export async function buildProof({ receipt, raw, node }) {
  if (receipt.pool !== 'ironwood') throw new Error('only Ironwood outputs can be checked on BNB Chain')
  const position = node.txids.indexOf(receipt.txid)
  if (position < 0) throw new Error('the block does not list this transaction')
  const tx = splitTransaction(raw)
  return {
    header: `0x${node.header}`,
    branch: await merkleBranch(node.txids, position),
    position: BigInt(position),
    txHead: `0x${bytesToHex(tx.txHead)}`,
    transparentDigest: digest('ZTxIdTranspaHash'),
    saplingDigest: digest('ZTxIdSaplingHash'),
    orchardDigest: digest('ZTxIdOrchardH_v6'),
    actions: `0x${bytesToHex(tx.actions)}`,
    tail: `0x${bytesToHex(tx.tail)}`,
    output: BigInt(receipt.index),
    ock: `0x${receipt.ock}`,
  }
}
