/*
  Unit tests for P2SH32 payment support in the BCH payment path used by the
  stager's x402 pin claim (_fundBchPayment -> minimal-slp-wallet send path).

  The pin-service serves P2SH32 payment addresses (cashaddr version byte 11,
  locking bytecode OP_HASH256 <32-byte hash256> OP_EQUAL = aa20<hash>87).
  All wallet tests here are offline: the wallet is built from a public BIP39
  test vector mnemonic and the transaction builder is fed fixed, fake UTXOs.
  No network calls, no real keys, nothing is broadcast.
*/

// Node built-ins
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'

// Global npm libraries
import { assert } from 'chai'
import sinon from 'sinon'
import BchWallet from 'minimal-slp-wallet'

// Local libraries
import {
  PATCHES,
  applyPatch,
  runPatches
} from '../../../patches/apply-patches.js'

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..'
)

// Public BIP39 test vector mnemonic. Never funded, never use for real funds.
const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const TEST_HD_PATH = "m/44'/145'/0'/0/0"

// P2SH32 cashaddr from the pin-service (version byte 11).
const P2SH32_ADDRESS = 'bitcoincash:pwkte358gcgm9rm62pj6m40wvvt06hky5ljzr68rnjxmsjm6u3yw6gy82cs8e'
const P2SH32_HASH = 'acbcc6874611b28f7a5065add5ee6316fd5ec4a7e421e8e39c8db84b7ae448ed'
const P2SH32_LOCKING_SCRIPT = `aa20${P2SH32_HASH}87`

// P2PKH (hash160 76a04053bda0a88bda5177b86a15c3b29f559873).
const P2PKH_ADDRESS = 'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a'
const P2PKH_LEGACY_ADDRESS = '1HiaTupadqQN66Tvgt7QSE5Wg13BUy25eN'

// P2SH20 (cashaddr version byte 8, same 20-byte hash).
const P2SH20_ADDRESS = 'bitcoincash:ppm2qsznhks23z7629mms6s4cwef74vcwvn0h829pq'
const P2SH20_LOCKING_SCRIPT = 'a91476a04053bda0a88bda5177b86a15c3b29f55987387'

// Fixed, fake UTXOs. The tx builder spends the smallest UTXO first.
const FAKE_UTXOS = [
  { tx_hash: 'a'.repeat(64), tx_pos: 0, value: 1000000 },
  { tx_hash: 'b'.repeat(64), tx_pos: 1, value: 500000 }
]

const PAYMENT_SAT = 3329

// Serialized P2SH32 output: value (8 bytes LE) + script length 0x23 + script.
const P2SH32_OUTPUT_HEX = `010d00000000000023${P2SH32_LOCKING_SCRIPT}`

// Historical canary quote: the pin-service used to quote the old PS010 §3.3 dust
// bound (546 sats) for small files, including the Gen-5 pool address above. A
// 546-sat output on a 35-byte P2SH32 locking script is below the dust floor the
// node enforces for that script size, so the broadcast is rejected with
// `dust (code 64)`. PS010 now sets a flat 4,000-sat minimum payment, so this
// quote can no longer occur in practice; the padding below stays as a defensive
// guard for any sub-dust quote.
const CANARY_QUOTE_SAT = 546

// Dust floor used by the payment path: (output script bytes + 148) * 3.
// 148 is the P2PKH input size convention used throughout this library; the
// factor of 3 covers relay + spending cost, matching the standard dust rule.
function dustFloorSats (outputScriptByteLength) {
  return (outputScriptByteLength + 148) * 3
}

const P2SH32_DUST_FLOOR = dustFloorSats(35) // 549

// Decode the outputs of a raw transaction hex into { value, script } objects.
function parseOutputs (hex) {
  const buf = Buffer.from(hex, 'hex')
  let offset = 4 // version

  const readVarInt = () => {
    const first = buf[offset]
    offset += 1
    if (first < 0xfd) return first
    if (first === 0xfd) {
      const value = buf.readUInt16LE(offset)
      offset += 2
      return value
    }
    throw new Error('unsupported varint in test helper')
  }

  const inputCount = readVarInt()
  for (let i = 0; i < inputCount; i++) {
    offset += 32 // txid
    offset += 4 // vout
    const scriptLen = readVarInt()
    offset += scriptLen
    offset += 4 // sequence
  }

  const outputCount = readVarInt()
  const outputs = []
  for (let i = 0; i < outputCount; i++) {
    const value = Number(buf.readBigUInt64LE(offset))
    offset += 8
    const scriptLen = readVarInt()
    const script = buf.subarray(offset, offset + scriptLen).toString('hex')
    offset += scriptLen
    outputs.push({ value, script })
  }

  return outputs
}

// Sum of the values of the fake UTXOs consumed by a transaction hex.
function sumInputValues (hex, utxos = FAKE_UTXOS) {
  const buf = Buffer.from(hex, 'hex')
  let offset = 4
  const inputCount = buf[offset]
  offset += 1
  let total = 0
  for (let i = 0; i < inputCount; i++) {
    const txHash = buf.subarray(offset, offset + 32).toString('hex')
    offset += 32
    const vout = buf.readUInt32LE(offset)
    offset += 4
    const scriptLen = buf[offset]
    offset += 1 + scriptLen + 4
    const utxo = utxos.find(u => u.tx_hash === txHash && u.tx_pos === vout)
    if (!utxo) throw new Error('test helper could not map input to a fake UTXO')
    total += utxo.value
  }
  return { inputCount, total }
}

// Golden transactions captured from the unpatched dependencies. The P2PKH and
// P2SH20 paths must stay byte-identical after the P2SH32 fix.
const GOLDEN_P2PKH_TXID = '1acc5ee4c970e08077c48a863977ab06ace290b7675dcef3ed3ba098d9591fb0'
const GOLDEN_P2PKH_HEX = '0200000001bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb010000006b483045022100a7afcaf4404946d476ac93e02fb5c35dfb794d2f7d5b1fe90df7d414a75c2d48022014627795d5417c927365455ca3607db1a97d7af61e37331b44f8c82afdc9ebd4412102bbe7dbcdf8b2261530a867df7180b17a90b482f74f2736b8a30d3f756e42e217ffffffff03010d0000000000001976a91476a04053bda0a88bda5177b86a15c3b29f55987388acd0070000000000001976a914203b64bfbaa9e58333295b621159ddebc591ecb188ac4b8b0700000000001976a914086a977c7dad32a56996af2ce90a727238d4899888ac00000000'
const GOLDEN_P2SH20_TXID = '0facac6fea1be12cef33556dcf21336610969e6ec66f0ac2bf626b595daf3af0'
const GOLDEN_P2SH20_HEX = '0200000001bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb010000006a47304402204e09657afd19fec3a0117de748c9b525b2ac7437b86c2e8f8acaf3c6c6b64526022039da70366efc51147e8de27dda35357bf88ff50d4f7687cb2601d7280c738348412102bbe7dbcdf8b2261530a867df7180b17a90b482f74f2736b8a30d3f756e42e217ffffffff03010d00000000000017a91476a04053bda0a88bda5177b86a15c3b29f55987387d0070000000000001976a914203b64bfbaa9e58333295b621159ddebc591ecb188ac4b8b0700000000001976a914086a977c7dad32a56996af2ce90a727238d4899888ac00000000'

// Build a payment transaction offline through the same code path that the
// stager's _fundBchPayment() uses (wallet.send -> sendBch.createTransaction).
function buildPaymentTransaction (wallet, address, amountSat = PAYMENT_SAT) {
  const walletInfo = {
    mnemonic: TEST_MNEMONIC,
    hdPath: TEST_HD_PATH,
    cashAddress: wallet.walletInfo.cashAddress,
    fee: 1.0
  }

  return wallet.sendBch.createTransaction(
    [{ address, amountSat }],
    walletInfo,
    JSON.parse(JSON.stringify(FAKE_UTXOS))
  )
}

describe('#P2SH32 payment support', () => {
  let wallet

  before(async () => {
    sinon.stub(console, 'log')

    // Ensure the vendored patches are applied even if postinstall was skipped
    // (e.g. a clean checkout installed with --ignore-scripts). Idempotent: no
    // writes when the markers are already present from postinstall.
    const { failed } = runPatches({ quiet: true })
    if (failed) {
      throw new Error(
        'Could not apply P2SH32 dependency patches. Run: node patches/apply-patches.js'
      )
    }

    wallet = new BchWallet(TEST_MNEMONIC, {
      restURL: 'http://localhost:1/',
      interface: 'rest-api',
      hdPath: TEST_HD_PATH
    })
    await wallet.walletInfoPromise
  })

  after(() => {
    sinon.restore()
  })

  describe('#vendored dependency patch layer', () => {
    let tmpRoot

    beforeEach(() => {
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p2sh32-patch-'))
    })

    afterEach(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    })

    // Copy a real dependency file into a temp repo root and normalize it to
    // its unpatched form, so the patch logic can be exercised hermetically
    // regardless of whether node_modules is currently patched or clean.
    function writeFixture (patch, mutate) {
      const fixturePath = path.join(tmpRoot, patch.file)
      fs.mkdirSync(path.dirname(fixturePath), { recursive: true })

      let content = fs.readFileSync(path.join(REPO_ROOT, patch.file), 'utf8')
      if (content.includes(patch.marker)) {
        content = content.replace(patch.replace, patch.find)
      }
      if (mutate) content = mutate(content)

      fs.writeFileSync(fixturePath, content)
    }

    it('should apply all three patches to fixture copies and be idempotent', () => {
      for (const patch of PATCHES) writeFixture(patch)

      const first = runPatches({ repoRoot: tmpRoot, quiet: true })
      assert.isFalse(first.failed)
      assert.deepEqual(
        first.results.map(r => r.result),
        ['applied', 'applied', 'applied']
      )

      for (const patch of PATCHES) {
        const content = fs.readFileSync(
          path.join(tmpRoot, patch.file),
          'utf8'
        )
        assert.isTrue(content.includes(patch.marker))
      }

      const second = runPatches({ repoRoot: tmpRoot, quiet: true })
      assert.isFalse(second.failed)
      assert.deepEqual(
        second.results.map(r => r.result),
        ['already applied', 'already applied', 'already applied']
      )

      const check = runPatches({
        repoRoot: tmpRoot,
        checkOnly: true,
        quiet: true
      })
      assert.isFalse(check.failed)
    })

    it('should report missing patches under --check without writing', () => {
      for (const patch of PATCHES) writeFixture(patch)

      const check = runPatches({
        repoRoot: tmpRoot,
        checkOnly: true,
        quiet: true
      })
      assert.isTrue(check.failed)
      assert.deepEqual(
        check.results.map(r => r.result),
        ['missing', 'missing', 'missing']
      )

      for (const patch of PATCHES) {
        const content = fs.readFileSync(
          path.join(tmpRoot, patch.file),
          'utf8'
        )
        assert.isFalse(content.includes(patch.marker))
      }
    })

    it('should fail loudly if a target snippet is missing', () => {
      for (const patch of PATCHES) writeFixture(patch)
      const patch = PATCHES[0]
      writeFixture(patch, content =>
        content.replace(patch.find, '// dependency upgraded, snippet gone')
      )

      assert.throws(
        () => applyPatch(patch, { repoRoot: tmpRoot }),
        /expected to find target snippet exactly once/
      )

      const check = runPatches({
        repoRoot: tmpRoot,
        checkOnly: true,
        quiet: true
      })
      assert.isTrue(check.failed)
      assert.include(
        check.results[0].error,
        'expected to find target snippet exactly once'
      )
    })

    it('should pass the CLI --check against the installed dependencies', () => {
      const script = path.join(REPO_ROOT, 'patches/apply-patches.js')
      assert.doesNotThrow(() => {
        execFileSync(process.execPath, [script, '--check'], {
          cwd: REPO_ROOT,
          stdio: 'pipe'
        })
      })
    })
  })

  describe('#vendored dependency patches', () => {
    it('should have the P2SH32 dependency patches applied', () => {
      const hint = 'Missing P2SH32 dependency patch. Run: node patches/apply-patches.js'
      assert.isFunction(wallet.bchjs.Address.isP2SH32Address, hint)
      assert.isFunction(
        wallet.bchjs.TransactionBuilder.p2sh32OutputScript,
        hint
      )
    })
  })

  describe('#cashaddr version byte 11 decode', () => {
    it('should decode the P2SH32 address as type P2SH with a 32-byte hash', () => {
      const decoded = wallet.bchjs.Address._decodeCashAddress(P2SH32_ADDRESS)

      assert.equal(decoded.prefix, 'bitcoincash')
      // Version byte 11 = type bits 0b001 (P2SH) + size bits 0b011 (32 bytes).
      assert.equal(decoded.type, 'P2SH')
      assert.equal(decoded.hash.length, 32)
      assert.equal(Buffer.from(decoded.hash).toString('hex'), P2SH32_HASH)
    })

    it('should detect P2SH32 addresses only', () => {
      assert.equal(
        wallet.bchjs.Address.isP2SH32Address(P2SH32_ADDRESS),
        true
      )
      assert.equal(
        wallet.bchjs.Address.isP2SH32Address(P2PKH_ADDRESS),
        false
      )
      assert.equal(
        wallet.bchjs.Address.isP2SH32Address(P2SH20_ADDRESS),
        false
      )
      assert.equal(
        wallet.bchjs.Address.isP2SH32Address(P2PKH_LEGACY_ADDRESS),
        false
      )
      assert.equal(wallet.bchjs.Address.isP2SH32Address('not-an-address'), false)
      assert.equal(wallet.bchjs.Address.isP2SH32Address(null), false)
      assert.equal(wallet.bchjs.Address.isP2SH32Address(undefined), false)
    })
  })

  describe('#TransactionBuilder P2SH32 output build', () => {
    it('should build the OP_HASH256 <hash256> OP_EQUAL locking script', () => {
      const script = wallet.bchjs.TransactionBuilder.p2sh32OutputScript(
        P2SH32_ADDRESS
      )

      assert.equal(script.toString('hex'), P2SH32_LOCKING_SCRIPT)
      // OP_HASH256 (0xaa) + push 32 bytes (0x20) + hash + OP_EQUAL (0x87)
      assert.equal(script.length, 35)
      assert.equal(script[0], 0xaa)
      assert.equal(script[1], 0x20)
      assert.equal(script[34], 0x87)
    })

    it('should return null for non-P2SH32 addresses', () => {
      assert.equal(
        wallet.bchjs.TransactionBuilder.p2sh32OutputScript(P2PKH_ADDRESS),
        null
      )
      assert.equal(
        wallet.bchjs.TransactionBuilder.p2sh32OutputScript(P2SH20_ADDRESS),
        null
      )
      assert.equal(
        wallet.bchjs.TransactionBuilder.p2sh32OutputScript(P2PKH_LEGACY_ADDRESS),
        null
      )
      assert.equal(
        wallet.bchjs.TransactionBuilder.p2sh32OutputScript('not-an-address'),
        null
      )
      assert.equal(wallet.bchjs.TransactionBuilder.p2sh32OutputScript(null), null)
    })

    it('should add a P2SH32 output to the underlying transaction', () => {
      const tb = new wallet.bchjs.TransactionBuilder()
      tb.addOutput(P2SH32_ADDRESS, PAYMENT_SAT)

      const out = tb.transaction.tx.outs[0]
      assert.equal(out.value, PAYMENT_SAT)
      assert.equal(out.script.toString('hex'), P2SH32_LOCKING_SCRIPT)
    })

    it('should keep the P2PKH and P2SH20 output scripts unchanged', () => {
      const p2pkhTb = new wallet.bchjs.TransactionBuilder()
      p2pkhTb.addOutput(P2PKH_ADDRESS, PAYMENT_SAT)
      assert.equal(
        p2pkhTb.transaction.tx.outs[0].script.toString('hex'),
        '76a91476a04053bda0a88bda5177b86a15c3b29f55987388ac'
      )

      const p2sh20Tb = new wallet.bchjs.TransactionBuilder()
      p2sh20Tb.addOutput(P2SH20_ADDRESS, PAYMENT_SAT)
      assert.equal(
        p2sh20Tb.transaction.tx.outs[0].script.toString('hex'),
        P2SH20_LOCKING_SCRIPT
      )
    })
  })

  describe('#createTransaction end-to-end (offline)', () => {
    it('should pay a P2SH32 address without throwing', async () => {
      const tx = await buildPaymentTransaction(wallet, P2SH32_ADDRESS)

      assert.isTrue(/^[0-9a-f]{64}$/.test(tx.txid))
      assert.isTrue(/^[0-9a-f]+$/.test(tx.hex))
      assert.include(tx.hex, P2SH32_OUTPUT_HEX)
    })

    it('should keep the P2PKH transaction byte-identical', async () => {
      const tx = await buildPaymentTransaction(wallet, P2PKH_ADDRESS)

      assert.equal(tx.txid, GOLDEN_P2PKH_TXID)
      assert.equal(tx.hex, GOLDEN_P2PKH_HEX)
    })

    it('should keep the P2SH20 transaction byte-identical', async () => {
      const tx = await buildPaymentTransaction(wallet, P2SH20_ADDRESS)

      assert.equal(tx.txid, GOLDEN_P2SH20_TXID)
      assert.equal(tx.hex, GOLDEN_P2SH20_HEX)
    })
  })

  describe('#dust floor for sub-dust (546-sat) quotes', () => {
    it('should reproduce the live failure: 546 sats is below the P2SH32 dust floor', () => {
      // The pin-service used to quote the legacy P2PKH-derived dust bound (546)
      // for the Gen-5 pool address, but the 35-byte P2SH32 locking script has a
      // higher dust floor, so the node rejects the broadcast as `dust (code 64)`.
      assert.equal(P2SH32_LOCKING_SCRIPT.length / 2, 35)
      assert.equal(P2SH32_DUST_FLOOR, 549)
      assert.isBelow(CANARY_QUOTE_SAT, P2SH32_DUST_FLOOR)
    })

    it('should pad a 546-sat P2SH32 output up to at least the dust floor', async () => {
      const tx = await buildPaymentTransaction(
        wallet,
        P2SH32_ADDRESS,
        CANARY_QUOTE_SAT
      )

      const outputs = parseOutputs(tx.hex)
      const payout = outputs.find(o => o.script === P2SH32_LOCKING_SCRIPT)
      assert.isDefined(payout, 'P2SH32 payout output should be present')
      assert.isAtLeast(payout.value, P2SH32_DUST_FLOOR)
      // The floor is rounded up to the next 100 sats (549 -> 600) as a small
      // safety margin for nodes that also count the output header bytes.
      assert.equal(payout.value, Math.ceil(P2SH32_DUST_FLOOR / 100) * 100)
      assert.equal(payout.value, 600)
      // The padding is a small dust-only top-up, not a re-pricing of the quote.
      assert.isBelow(payout.value - CANARY_QUOTE_SAT, 100)
    })

    it('should absorb the P2SH32 padding from change, leaving the fee unchanged', async () => {
      const paddedTx = await buildPaymentTransaction(
        wallet,
        P2SH32_ADDRESS,
        CANARY_QUOTE_SAT
      )
      const unpaddedTx = await buildPaymentTransaction(
        wallet,
        P2PKH_ADDRESS,
        CANARY_QUOTE_SAT
      )

      const feeOf = hex => {
        const { total } = sumInputValues(hex)
        const outputTotal = parseOutputs(hex).reduce(
          (sum, o) => sum + o.value,
          0
        )
        return total - outputTotal
      }

      // Same fake UTXOs and the same 546-sat quote: the P2SH32 padding must come
      // out of the change output, not out of the miner fee.
      assert.equal(feeOf(paddedTx.hex), feeOf(unpaddedTx.hex))
      assert.isAtLeast(feeOf(paddedTx.hex), 260)
    })

    it('should not pad P2PKH or P2SH20 outputs quoted at 546 sats', async () => {
      const p2pkhTx = await buildPaymentTransaction(
        wallet,
        P2PKH_ADDRESS,
        CANARY_QUOTE_SAT
      )
      const p2pkhPayout = parseOutputs(p2pkhTx.hex).find(
        o => o.script === '76a91476a04053bda0a88bda5177b86a15c3b29f55987388ac'
      )
      assert.equal(p2pkhPayout.value, CANARY_QUOTE_SAT)

      const p2sh20Tx = await buildPaymentTransaction(
        wallet,
        P2SH20_ADDRESS,
        CANARY_QUOTE_SAT
      )
      const p2sh20Payout = parseOutputs(p2sh20Tx.hex).find(
        o => o.script === P2SH20_LOCKING_SCRIPT
      )
      assert.equal(p2sh20Payout.value, CANARY_QUOTE_SAT)
    })

    it('should leave an output already above the dust floor untouched', async () => {
      const tx = await buildPaymentTransaction(wallet, P2SH32_ADDRESS)

      const payout = parseOutputs(tx.hex).find(
        o => o.script === P2SH32_LOCKING_SCRIPT
      )
      assert.equal(payout.value, PAYMENT_SAT)
      assert.include(tx.hex, P2SH32_OUTPUT_HEX)
    })
  })
})
