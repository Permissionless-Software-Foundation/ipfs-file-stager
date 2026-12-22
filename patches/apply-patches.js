/*
  Applies the minimal P2SH32 payment patches to the published dependencies in
  node_modules. See patches/README.md for the root cause and why these patches
  are vendored here.

  The script is idempotent: each patch carries a marker that is written into
  the patched file. If the marker is already present the patch is skipped. If
  the target snippet can not be found (e.g. a dependency was upgraded and the
  code changed), the script exits non-zero so the failure is loud rather than
  silently regressing P2SH32 payments.

  Run with: node patches/apply-patches.js
  Check only (no writes, exits non-zero if any patch is missing):
    node patches/apply-patches.js --check
*/

import fs from 'fs'
import path from 'path'

// Hack to get __dirname back.
import * as url from 'url'
const __dirname = url.fileURLToPath(new URL('.', import.meta.url))

const REPO_ROOT = path.resolve(__dirname, '..')

// Marker prefix added to every patched file, so a patch can be detected even
// if only part of it is present.
const MARKER_PREFIX = 'P2SH32-PATCH(ipfs-file-stager):'

const PATCHES = [
  {
    id: 'bch-js-address-isP2SH32Address',
    marker: `${MARKER_PREFIX} address.isP2SH32Address`,
    file: 'node_modules/@psf/bch-js/src/address.js',
    find: `  // Translate address from any address format into a specific format.
  toLegacyAddress (address) {`,
    replace: `  // ${MARKER_PREFIX} address.isP2SH32Address
  // Detect a P2SH32 cash address: cashaddr version byte 11 (type P2SH bits
  // 0b001 = 8, hash size bits 0b011 = 3). P2SH32 addresses hash a 32-byte
  // hash256 with OP_HASH256 and can not be represented in legacy base58.
  isP2SH32Address (address) {
    if (typeof address !== 'string') return false

    let decoded
    try {
      decoded = this._decodeCashAddress(address)
    } catch (error) {
      return false
    }

    // Restrict to BCH prefixes; ecashaddrjs also decodes eCash (XEC) prefixes.
    if (!['bitcoincash', 'bchtest', 'bchreg'].includes(decoded.prefix)) {
      return false
    }

    // ecashaddrjs maps version byte 11 to type 'P2SH' with a 32-byte hash.
    return decoded.type === 'P2SH' && decoded.hash.length === 32
  }

  // Translate address from any address format into a specific format.
  toLegacyAddress (address) {`
  },
  {
    id: 'bch-js-transaction-builder-p2sh32',
    marker: `${MARKER_PREFIX} transaction-builder.p2sh32OutputScript`,
    file: 'node_modules/@psf/bch-js/src/transaction-builder.js',
    find: `  addOutput (scriptPubKey, amount) {
    try {
      this.transaction.addOutput(
        TransactionBuilder._address.toLegacyAddress(scriptPubKey),
        amount
      )
    } catch (error) {
      this.transaction.addOutput(scriptPubKey, amount)
    }
  }`,
    replace: `  addOutput (scriptPubKey, amount) {
    // ${MARKER_PREFIX} transaction-builder.p2sh32OutputScript
    // P2SH32 cash addresses can not be represented in legacy base58, so build
    // the locking script directly before trying the legacy address path.
    const p2sh32Script = TransactionBuilder.p2sh32OutputScript(scriptPubKey)
    if (p2sh32Script) {
      this.transaction.addOutput(p2sh32Script, amount)
      return
    }

    try {
      this.transaction.addOutput(
        TransactionBuilder._address.toLegacyAddress(scriptPubKey),
        amount
      )
    } catch (error) {
      this.transaction.addOutput(scriptPubKey, amount)
    }
  }

  // Build the P2SH32 locking script for a P2SH32 cash address, or return null
  // if the input is not a P2SH32 cash address.
  // Locking bytecode: OP_HASH256 <32-byte hash256> OP_EQUAL -> aa20<hash>87
  static p2sh32OutputScript (address) {
    if (typeof address !== 'string') return null
    if (
      !TransactionBuilder._address ||
      !TransactionBuilder._address.isP2SH32Address(address)
    ) {
      return null
    }

    const { hash } = TransactionBuilder._address._decodeCashAddress(address)

    return Buffer.concat([
      Buffer.from([0xaa, 0x20]),
      Buffer.from(hash),
      Buffer.from([0x87])
    ])
  }`
  },
  {
    id: 'minimal-slp-wallet-send-bch-p2sh32',
    marker: `${MARKER_PREFIX} send-bch.createTransaction`,
    file: 'node_modules/minimal-slp-wallet/lib/send-bch.js',
    find: `      // Determine the UTXOs needed to be spent for this TX, and the change
      // that will be returned to the wallet.
      const { necessaryUtxos, change } = this.getNecessaryUtxosAndChange(
        outputs,
        utxos,
        walletInfo.fee
      )

      // Create an instance of the Transaction Builder.
      const transactionBuilder = new this.bchjs.TransactionBuilder()

      // Add inputs
      necessaryUtxos.forEach(utxo => {
        transactionBuilder.addInput(utxo.tx_hash, utxo.tx_pos)
      })

      // Add outputs
      outputs.forEach(receiver => {
        transactionBuilder.addOutput(
          this.bchjs.Address.toLegacyAddress(receiver.address),
          receiver.amountSat)
      })`,
    replace: `      // ${MARKER_PREFIX} send-bch.createTransaction
      // P2SH32 dust padding. The pin-service quotes the legacy P2PKH dust
      // bound (546 sats), but a P2SH32 output locks a 35-byte script
      // (aa20<hash256>87) whose dust floor is ((35 + 148) * 3) = 549 sats, so
      // a 546-sat output is rejected by the node as 'dust (code 64)'.
      // Top the output up to the dust floor, rounded up to the next 100 sats
      // (600) as a small safety margin. Only P2SH32 destinations are padded;
      // P2PKH and P2SH20 outputs stay byte-identical. Done before the UTXO and
      // change calculation so the change output absorbs the top-up and the
      // miner fee is unchanged.
      const txOutputs = outputs.map(receiver => {
        const output = Object.assign({}, receiver)

        if (!this.bchjs.Address.isP2SH32Address(output.address)) return output

        const script = this.bchjs.TransactionBuilder.p2sh32OutputScript(
          output.address
        )
        const dustFloor = Math.ceil(((script.length + 148) * 3) / 100) * 100

        if (output.amountSat < dustFloor) {
          console.log(
            'P2SH32 output to ' + output.address + ' raised from ' +
            output.amountSat + ' to ' + dustFloor + ' sats (dust floor).'
          )
          output.amountSat = dustFloor
        }

        return output
      })

      // Determine the UTXOs needed to be spent for this TX, and the change
      // that will be returned to the wallet.
      const { necessaryUtxos, change } = this.getNecessaryUtxosAndChange(
        txOutputs,
        utxos,
        walletInfo.fee
      )

      // Create an instance of the Transaction Builder.
      const transactionBuilder = new this.bchjs.TransactionBuilder()

      // Add inputs
      necessaryUtxos.forEach(utxo => {
        transactionBuilder.addInput(utxo.tx_hash, utxo.tx_pos)
      })

      // Add outputs
      // P2SH32 cash addresses have a 32-byte hash and can not be converted to
      // a legacy address. Pass them through unchanged; the TransactionBuilder
      // builds the P2SH32 locking script directly.
      txOutputs.forEach(receiver => {
        const address = this.bchjs.Address.isP2SH32Address(receiver.address)
          ? receiver.address
          : this.bchjs.Address.toLegacyAddress(receiver.address)

        transactionBuilder.addOutput(address, receiver.amountSat)
      })`
  }
]

function applyPatch (patch, { checkOnly = false, repoRoot = REPO_ROOT } = {}) {
  const filePath = path.join(repoRoot, patch.file)

  let content
  try {
    content = fs.readFileSync(filePath, 'utf8')
  } catch (err) {
    throw new Error(
      `Patch ${patch.id}: could not read ${patch.file}: ${err.message}`
    )
  }

  if (content.includes(patch.marker)) return 'already applied'

  const occurrences = content.split(patch.find).length - 1
  if (occurrences !== 1) {
    throw new Error(
      `Patch ${patch.id}: expected to find target snippet exactly once in ` +
      `${patch.file}, found ${occurrences}. The dependency version may have ` +
      'changed; re-check patches/README.md before fixing.'
    )
  }

  if (checkOnly) return 'missing'

  const patched = content.replace(patch.find, patch.replace)
  fs.writeFileSync(filePath, patched)
  return 'applied'
}

function runPatches ({ checkOnly = false, repoRoot = REPO_ROOT, quiet = false } = {}) {
  const log = quiet ? () => {} : console.log
  const error = quiet ? () => {} : console.error
  const results = []
  let failed = false

  for (const patch of PATCHES) {
    try {
      const result = applyPatch(patch, { checkOnly, repoRoot })
      results.push({ id: patch.id, result })
      log(`[p2sh32-patch] ${patch.id}: ${result}`)
      if (checkOnly && result !== 'already applied') failed = true
    } catch (err) {
      results.push({ id: patch.id, error: err.message })
      error(`[p2sh32-patch] ERROR: ${err.message}`)
      failed = true
    }
  }

  if (failed) {
    error(
      '[p2sh32-patch] P2SH32 payment patches are NOT applied. ' +
      'Run: node patches/apply-patches.js'
    )
  }

  return { failed, results }
}

function main () {
  const checkOnly = process.argv.includes('--check')
  const { failed } = runPatches({ checkOnly })
  if (failed) process.exit(1)
}

const isDirectRun = process.argv[1] &&
  path.resolve(process.argv[1]) === url.fileURLToPath(import.meta.url)

if (isDirectRun) main()

export { PATCHES, MARKER_PREFIX, applyPatch, runPatches }
