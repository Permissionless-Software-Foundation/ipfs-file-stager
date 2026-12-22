#!/usr/bin/env node
/*
  scripts/canary-x402-pin.mjs

  End-to-end x402 canary for a DEPLOYED ipfs-file-stager (not a unit test).
  It exercises the same flow as examples/x402-pin-client.mjs (which it imports)
  and asserts each step, then prints a receipts block suitable for pasting into
  #team. Exit code 0 = pass, 1 = fail (failures are verbose, step by step).

  ⚠ This spends real money: one USDC payment (at least X402_MIN_CHARGE_USDC on
  the stager) plus the BCH pin claim funded by the stager's wallet. Point it at
  a Base Sepolia deployment with X402_NETWORK=eip155:84532 to test for free.

  ── Environment (NO key values are committed to this repo) ──────────────────

    STAGER_URL=https://file-stage.fullstack.cash   # deployed stager, no trailing slash
    EVM_PRIVATE_KEY=0x<64 hex chars>               # paying wallet key (SECRET — env only)
    # X402_WALLET_KEY is accepted as an alias for EVM_PRIVATE_KEY.

    BASE_RPC_URL=https://mainnet.base.org          # optional (Permit2/EIP-2612 only)
    X402_NETWORK=eip155:8453                       # optional; defaults to the manifest network

    # Optional: skip the upload step by passing a CID + filename already staged.
    CANARY_CID=bafy...
    CANARY_FILENAME=test.txt
    CANARY_SIZE_MB=1

  ── Usage ──────────────────────────────────────────────────────────────────

    node scripts/canary-x402-pin.mjs
    # or: npm run canary:x402

  ── What it asserts ────────────────────────────────────────────────────────

    1. GET  /.well-known/x402 parses and has a v2 resource with a dynamic
       exact/USDC accept (payTo set, minimum > 0, network eip155:*)
    2. (unless CANARY_CID) POST /ipfs/upload stages a fresh test file -> CID
    3. POST /ipfs/generatePinClaim without payment -> HTTP 402 whose
       PaymentRequired payload has a usable exact accept: amount > 0,
       0x payTo (matching the manifest), EIP-712 domain (extra.name/version),
       maxTimeoutSeconds > 0
    4. PAYMENT-SIGNATURE header is built (USDC EIP-3009 authorization)
    5. The retried request returns HTTP 200 with a PAYMENT-RESPONSE settlement
       (success, transaction) and a claim receipt (paymentTxid, claimTxid)
*/

import { pathToFileURL } from 'node:url'

import {
  DEFAULT_NETWORK,
  resolveClientConfig,
  assertPrivateKey,
  isEvmAddress,
  createEvmSigner,
  createX402HttpClient,
  fetchX402Manifest,
  decodePaymentRequired,
  selectAcceptRequirement,
  hasEvmDomain,
  buildPaymentSignatureHeaders,
  decodeSettlementResponse,
  readResponseBody,
  summarizeManifest
} from '../examples/x402-pin-client.mjs'

const USDC_DECIMALS = 6
const TXID_RE = /^[0-9a-fA-F]{64}$/

class CanaryAssertionError extends Error {}

function check (condition, message) {
  if (!condition) throw new CanaryAssertionError(message)
}

function usdcFromAtomic (atomic) {
  return Number(atomic) / 10 ** USDC_DECIMALS
}

function makeLog (logImpl) {
  const lines = []
  const emit = (msg) => {
    lines.push(msg)
    logImpl(msg)
  }
  return {
    lines,
    step: (n, title) => emit(`[canary] step ${n}: ${title}`),
    info: (msg) => emit(`[canary]   ${msg}`),
    ok: (msg) => emit(`[canary]   OK: ${msg}`)
  }
}

// Step 1: discovery manifest.
function assertManifest (manifest, network) {
  check(manifest && typeof manifest === 'object', 'manifest is not a JSON object')
  check(manifest.x402Version === 2, `manifest x402Version is ${manifest.x402Version}, expected 2`)
  check(Array.isArray(manifest.resources) && manifest.resources.length > 0, 'manifest has no resources[]')

  const resource = manifest.resources[0]
  check(typeof resource.resource === 'string' && resource.resource.length > 0, 'manifest resource.resource is missing')
  check(Array.isArray(resource.accepts) && resource.accepts.length > 0, 'manifest resource has no accepts[]')

  const accept = resource.accepts.find(a => a && a.scheme === 'exact') || resource.accepts[0]
  check(accept.scheme === 'exact', `manifest accept scheme is ${accept.scheme}, expected exact`)
  check(/^eip155:\d+$/.test(String(accept.network || '')), `manifest accept network "${accept.network}" is not an eip155 CAIP-2 id`)
  if (network) {
    check(accept.network === network, `manifest accept network ${accept.network} does not match configured ${network}`)
  }
  check(isEvmAddress(accept.payTo), `manifest accept payTo "${accept.payTo}" is not a 0x EVM address`)
  check(accept.price && accept.price.dynamic === true, 'manifest accept price.dynamic is not true (council pricing expected)')
  check(Number(accept.price.minimum) > 0, `manifest accept price.minimum is not > 0 (got ${accept.price.minimum})`)

  return { resource, accept }
}

// Step 3: the 402 PaymentRequired payload.
function assertPaymentRequired (paymentRequired, { network, manifestPayTo }) {
  const requirement = selectAcceptRequirement(paymentRequired, { network })

  check(/^[0-9]+$/.test(requirement.amount) && BigInt(requirement.amount) > 0n, `402 amount is not > 0 (got ${requirement.amount})`)
  check(isEvmAddress(requirement.payTo), `402 payTo "${requirement.payTo}" is not a 0x EVM address`)
  check(requirement.network === network, `402 accept network ${requirement.network} does not match ${network}`)
  check(
    Number(requirement.maxTimeoutSeconds) > 0,
    `402 accept maxTimeoutSeconds is not > 0 (got ${requirement.maxTimeoutSeconds})`
  )
  check(
    hasEvmDomain(requirement),
    `402 accept for ${requirement.network} is missing the EIP-712 domain (extra.name/version) required for ` +
    'EIP-3009 signing/verification. Redeploy the stager with the EIP-712 extra fix.'
  )
  if (manifestPayTo) {
    check(
      requirement.payTo.toLowerCase() === String(manifestPayTo).toLowerCase(),
      `402 payTo ${requirement.payTo} does not match manifest payTo ${manifestPayTo}`
    )
  }

  return requirement
}

// Step 5: the paid response + settlement.
function assertPaidResponse (result) {
  check(result.status === 200, `paid retry returned HTTP ${result.status}, expected 200; body: ${JSON.stringify(result.body)}`)
  check(result.settlement, 'paid response has no PAYMENT-RESPONSE settlement header')
  check(result.settlement.success !== false, `settlement reported failure: ${JSON.stringify(result.settlement)}`)
  check(
    typeof result.settlement.transaction === 'string' && result.settlement.transaction.length > 0,
    `settlement has no transaction: ${JSON.stringify(result.settlement)}`
  )

  const body = result.body
  check(body && typeof body === 'object', `claim body is not JSON: ${JSON.stringify(body)}`)
  check(body.success === true, `claim body.success is not true: ${JSON.stringify(body)}`)
  check(TXID_RE.test(String(body.paymentTxid || '')), `claim body.paymentTxid is not a 64-hex txid: ${body.paymentTxid}`)
  check(TXID_RE.test(String(body.claimTxid || '')), `claim body.claimTxid is not a 64-hex txid: ${body.claimTxid}`)

  return body
}

function formatReceipts ({ cfg, network, signer, manifest, requirement, result, cid, filename }) {
  const body = result.body || {}
  const settlement = result.settlement || {}
  const lines = [
    '==================== x402 PIN CLAIM CANARY RECEIPTS ====================',
    `stager            : ${cfg.stagerUrl}`,
    `network           : ${network}`,
    `resource          : ${manifest?.resources?.[0]?.resource || '(unknown)'}`,
    `payer             : ${signer.address}`,
    `payTo             : ${requirement.payTo}`,
    `amount            : ${requirement.amount} atomic (${usdcFromAtomic(requirement.amount)} USDC)`,
    `x402 payment ref  : ${body.x402?.reference || '(not reported)'}`,
    `x402 settle tx    : ${settlement.transaction}`,
    `settle success    : ${settlement.success === true}`,
    `facilitator       : ${body.x402?.facilitator || '(not reported)'}`,
    `BCH paymentTxid   : ${body.paymentTxid}`,
    `claimTxid         : ${body.claimTxid}`,
    `cid / filename    : ${cid} / ${filename}`,
    '========================================================================'
  ]
  return lines.join('\n')
}

// Run the canary. Deps are injectable so the flow can be unit-tested offline.
//   deps = { env?, fetchImpl?, log? }
// Returns { ok, receipts?, error? }
export async function runCanary (deps = {}) {
  const env = deps.env || process.env
  const fetchImpl = deps.fetchImpl || globalThis.fetch
  const logImpl = deps.log || ((msg) => console.log(msg))
  const log = makeLog(logImpl)

  let step = 0
  try {
    step = 1
    log.step(step, 'configuration')
    const cfg = resolveClientConfig(env)
    check(cfg.stagerUrl, 'STAGER_URL is required (the deployed stager base URL)')
    const privateKey = assertPrivateKey(cfg.privateKey)
    log.info(`stager: ${cfg.stagerUrl}`)
    log.info(`configured network: ${cfg.network}`)
    log.ok('STAGER_URL and EVM private key are present and well-formed')

    step = 2
    log.step(step, 'GET /.well-known/x402 discovery manifest')
    const { manifest } = await fetchX402Manifest(cfg.stagerUrl, { fetchImpl })
    log.info(`manifest: ${JSON.stringify(summarizeManifest(manifest))}`)
    // Adopt the manifest's network unless the operator pinned X402_NETWORK.
    const network = String(env.X402_NETWORK || '').trim() || manifest?.network || cfg.network || DEFAULT_NETWORK
    const { accept: manifestAccept } = assertManifest(manifest, network)
    log.ok(`manifest parses: v2, ${network}, payTo ${manifestAccept.payTo}, dynamic price min ${manifestAccept.price.minimum} USDC`)
    if (!manifestAccept.extra?.name) {
      log.info('WARN: manifest accept has no EIP-712 extra.name/version (the 402 quote is checked separately)')
    }

    step = 3
    let cid = cfg.cid
    let filename = cfg.filename
    if (cid && filename) {
      log.step(step, `reusing staged file from env: ${cid} (${filename})`)
      log.ok('CANARY_CID / CANARY_FILENAME provided; skipping upload')
    } else {
      log.step(step, 'POST /ipfs/upload (stage a fresh tiny test file)')
      const stamp = new Date().toISOString()
      const content = `x402 canary ping ${stamp}\n`
      filename = `x402-canary-${Date.now()}.txt`
      const form = new FormData()
      form.append('file', new Blob([content], { type: 'text/plain' }), filename)

      const uploadUrl = `${cfg.stagerUrl}/ipfs/upload`
      const uploadResponse = await fetchImpl(uploadUrl, { method: 'POST', body: form })
      const uploadBody = await readResponseBody(uploadResponse)
      check(
        uploadResponse.status === 200,
        `POST ${uploadUrl} returned HTTP ${uploadResponse.status}: ${JSON.stringify(uploadBody)}`
      )
      check(uploadBody && uploadBody.success === true, `upload body.success is not true: ${JSON.stringify(uploadBody)}`)
      check(typeof uploadBody.cid === 'string' && uploadBody.cid.length > 0, `upload returned no cid: ${JSON.stringify(uploadBody)}`)
      cid = uploadBody.cid
      log.ok(`staged ${filename} (${content.length} bytes) -> ${cid}`)
    }

    step = 4
    log.step(step, 'POST /ipfs/generatePinClaim without payment -> expect 402')
    const claimUrl = `${cfg.stagerUrl}/ipfs/generatePinClaim`
    const claimBody = { cid, filename }
    if (cfg.sizeInMb) claimBody.sizeInMb = cfg.sizeInMb

    const unpaidResponse = await fetchImpl(claimUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(claimBody)
    })
    const unpaidBody = await readResponseBody(unpaidResponse)
    check(
      unpaidResponse.status === 402,
      `expected HTTP 402 for an unpaid claim, got HTTP ${unpaidResponse.status}: ${JSON.stringify(unpaidBody)}`
    )
    log.ok('unpaid request rejected with HTTP 402')

    const { paymentRequired, source } = decodePaymentRequired({
      headers: unpaidResponse.headers,
      body: unpaidBody
    })
    log.info(`PaymentRequired decoded from ${source}: x402Version ${paymentRequired.x402Version}`)

    const requirement = assertPaymentRequired(paymentRequired, {
      network,
      manifestPayTo: manifestAccept.payTo
    })
    log.ok(
      `accepts valid: exact@${requirement.network} amount ${requirement.amount} ` +
      `(${usdcFromAtomic(requirement.amount)} USDC) payTo ${requirement.payTo} ` +
      `domain "${requirement.extra.name}" v${requirement.extra.version} ` +
      `timeout ${requirement.maxTimeoutSeconds}s`
    )

    step = 5
    log.step(step, 'build USDC EIP-3009 payment payload + PAYMENT-SIGNATURE header')
    const signer = await createEvmSigner(privateKey, { rpcUrl: cfg.rpcUrl })
    log.info(`payer: ${signer.address}`)
    const httpClient = createX402HttpClient(signer, { networks: [network] })

    const {
      paymentPayload,
      headers: paymentHeaders,
      requirement: signedRequirement
    } = await buildPaymentSignatureHeaders(paymentRequired, {
      httpClient,
      network,
      log: (msg) => log.info(msg)
    })

    const signatureHeader = paymentHeaders['PAYMENT-SIGNATURE']
    check(
      typeof signatureHeader === 'string' && signatureHeader.length > 0,
      `PAYMENT-SIGNATURE header was not built: ${JSON.stringify(paymentHeaders)}`
    )
    log.ok(
      `PAYMENT-SIGNATURE built (${signatureHeader.length} base64 chars) for ${signedRequirement.amount} atomic USDC; ` +
      `nonce ${paymentPayload?.payload?.authorization?.nonce}`
    )

    step = 6
    log.step(step, 'retry POST /ipfs/generatePinClaim with PAYMENT-SIGNATURE')
    const paidResponse = await fetchImpl(claimUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...paymentHeaders },
      body: JSON.stringify(claimBody)
    })
    const paidBody = await readResponseBody(paidResponse)
    const settlement = decodeSettlementResponse(paidResponse.headers)
    log.info(`retry returned HTTP ${paidResponse.status}`)

    const result = { status: paidResponse.status, body: paidBody, settlement }
    const claim = assertPaidResponse(result)
    log.ok(`HTTP 200 + settlement tx ${settlement.transaction}`)
    log.ok(`claim receipt: paymentTxid ${claim.paymentTxid}, claimTxid ${claim.claimTxid}`)

    const receipts = formatReceipts({
      cfg,
      network,
      signer,
      manifest,
      requirement: signedRequirement,
      result,
      cid,
      filename
    })
    logImpl('')
    logImpl(receipts)
    logImpl('')
    logImpl('[canary] PASS')

    return { ok: true, receipts, claim, settlement }
  } catch (err) {
    logImpl('')
    logImpl(`[canary] FAIL at step ${step}: ${err.message}`)
    if (!(err instanceof CanaryAssertionError) && err.stack) {
      logImpl(err.stack)
    }
    logImpl('[canary] FAIL')
    return { ok: false, error: err, failedStep: step }
  }
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
if (isMain) {
  runCanary()
    .then(result => {
      process.exitCode = result.ok ? 0 : 1
    })
    .catch(err => {
      console.error('[canary] unexpected error:', err)
      process.exitCode = 1
    })
}
