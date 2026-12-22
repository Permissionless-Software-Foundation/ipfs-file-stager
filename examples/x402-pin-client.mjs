#!/usr/bin/env node
/*
  examples/x402-pin-client.mjs

  Reference x402 client for this stager (x402 v2, USDC on Base, EIP-3009
  `exact` scheme). This is the template agents copy: wrap fetch/axios, and on a
  402 Payment Required response read the PaymentRequired payload, build the
  USDC payment payload with the @x402 client-side scheme libs, retry the
  request with the PAYMENT-SIGNATURE header, then print the settlement
  (PAYMENT-RESPONSE) + the response body.

  It follows the @x402 v2 HTTP client pattern (the same shape as the x402-bch
  spec's axios-402-handler reference client, adapted to x402/USDC-Base and the
  stager's POST /ipfs/generatePinClaim route).

  Dev/test deploys use the existing credentials provided via env; rotate all
  keys before production and never commit key values to the repo.

  ── Environment (NO key values are committed to this repo) ──────────────────

    # Base URL of the deployed stager (no trailing slash)
    STAGER_URL=https://file-stage.fullstack.cash

    # EVM private key of the paying wallet: 0x + 64 hex chars.
    # SECRET. Export it in your shell; never commit it. X402_WALLET_KEY is
    # accepted as an alias.
    EVM_PRIVATE_KEY=0x<64 hex chars — your paying wallet key>

    # Optional: Base RPC URL. Only needed for the Permit2 / EIP-2612
    # readContract path; the USDC EIP-3009 path used by this stager does NOT
    # need it.
    BASE_RPC_URL=https://mainnet.base.org

    # Optional: CAIP-2 network the client will pay on. Default eip155:8453
    # (Base mainnet). Use eip155:84532 for Base Sepolia test deployments.
    X402_NETWORK=eip155:8453

    # The CID + filename of a file already staged on the stager (POST
    # /ipfs/upload) that the demo below asks a pin claim for.
    X402_DEMO_CID=bafy...
    X402_DEMO_FILENAME=test.txt
    X402_DEMO_SIZE_MB=1

  ── Usage ──────────────────────────────────────────────────────────────────

    node examples/x402-pin-client.mjs

  The demo:
    1. GET  /.well-known/x402            (discovery manifest)
    2. POST /ipfs/generatePinClaim       (unpaid -> 402 Payment Required)
    3. parse the 402 PaymentRequired payload (PAYMENT-REQUIRED header, v2)
    4. sign the USDC EIP-3009 authorization and pay
    5. retry with the PAYMENT-SIGNATURE header -> 200
    6. print the VerifyResponse (PAYMENT-RESPONSE) + claim receipt
       (paymentTxid, claimTxid)

  ── Note on duplicate headers ──────────────────────────────────────────────

  Some proxies/clients join duplicate response headers with a comma (or an
  edge proxy may copy a header that was already forwarded). If you ever see a
  PAYMENT-REQUIRED / PAYMENT-RESPONSE parse error, read the first value:
  getHeaderValue() below already does this for base64 x402 headers.

  ── Notes on the dependencies ──────────────────────────────────────────────

  - The payment payload is built by @x402/core (x402Client / x402HTTPClient)
    plus the EVM `exact` client scheme in @x402/evm/exact/client — both are
    already dependencies of this repo (see package.json). @x402/fetch (a thin
    fetch wrapper) is not installed and is not needed: this file IS the
    wrapper.
  - The EVM signer is a viem account. viem is a (nested, not hoisted)
    transitive dependency of @x402/evm, so it is resolved relative to
    @x402/evm instead of the repo root. If you vendor this example into
    another project, `npm i viem` and import `privateKeyToAccount` directly.
*/

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

// The @x402 classes are exported with lowercase names; alias them so
// `new` satisfies standard's new-cap rule.
import { x402Client as X402Client, x402HTTPClient as X402HTTPClient } from '@x402/core/client'
import { registerExactEvmScheme } from '@x402/evm/exact/client'

export const DEFAULT_NETWORK = 'eip155:8453'

// Known canonical Base USDC EIP-712 domains. Used only as a fallback when a
// server's 402 payment requirements omit `extra.name` / `extra.version`.
export const USDC_EIP712_DOMAINS = {
  'eip155:8453': { name: 'USD Coin', version: '2' },
  'eip155:84532': { name: 'USDC', version: '2' }
}

const USDC_EIP712_BY_ASSET = {
  '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': { name: 'USD Coin', version: '2' },
  '0x036cbd53842c5426634e7929541ec2318f3dcf7e': { name: 'USDC', version: '2' }
}

const EVM_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/
const EVM_PRIVATE_KEY_RE = /^0x[a-fA-F0-9]{64}$/
const USDC_DECIMALS = 6

// ── Config ──────────────────────────────────────────────────────────────────

export function resolveClientConfig (env = process.env) {
  const stagerUrl = String(env.STAGER_URL || '').trim().replace(/\/+$/, '')
  const privateKey = String(env.EVM_PRIVATE_KEY || env.X402_WALLET_KEY || '').trim()
  const rpcUrl = String(env.BASE_RPC_URL || '').trim() || null
  const network = String(env.X402_NETWORK || DEFAULT_NETWORK).trim()

  const cid = String(env.CANARY_CID || env.X402_DEMO_CID || '').trim()
  const filename = String(env.CANARY_FILENAME || env.X402_DEMO_FILENAME || '').trim()
  const rawSize = env.CANARY_SIZE_MB ?? env.X402_DEMO_SIZE_MB
  const sizeInMb = Number(rawSize)

  return {
    stagerUrl,
    privateKey,
    rpcUrl,
    network,
    cid,
    filename,
    sizeInMb: Number.isFinite(sizeInMb) && sizeInMb > 0 ? sizeInMb : undefined
  }
}

export function assertPrivateKey (privateKey) {
  const key = String(privateKey || '').trim()
  if (!EVM_PRIVATE_KEY_RE.test(key)) {
    throw new Error(
      'EVM_PRIVATE_KEY (or X402_WALLET_KEY) must be a 0x-prefixed 32-byte hex private key. ' +
      'Export it in the environment; never commit a key value.'
    )
  }
  return key
}

export function isEvmAddress (value) {
  return EVM_ADDRESS_RE.test(String(value || ''))
}

// ── 402 parsing ─────────────────────────────────────────────────────────────

// Normalize a header value to a single string. Node's raw header arrays and
// duplicate headers joined by a proxy / fetch Headers.get (comma-separated)
// collapse to the first value. x402 payload headers are base64, which never
// contains a comma, so this is safe for PAYMENT-REQUIRED / PAYMENT-RESPONSE.
function firstHeaderValue (value) {
  if (Array.isArray(value)) return value.length ? String(value[0]) : null
  if (value === undefined || value === null) return null
  const str = String(value)
  const comma = str.indexOf(',')
  return comma === -1 ? str : str.slice(0, comma).trim()
}

// Read a header from either a fetch Headers instance or a plain object.
export function getHeaderValue (headers, name) {
  if (!headers) return null
  if (typeof headers.get === 'function') {
    return firstHeaderValue(headers.get(name))
  }
  const lower = String(name).toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return firstHeaderValue(headers[key])
  }
  return null
}

export function decodeBase64Json (value, label = 'base64 JSON value') {
  try {
    return JSON.parse(Buffer.from(String(value).trim(), 'base64').toString('utf8'))
  } catch (err) {
    throw new Error(`Could not decode ${label}: ${err.message}`)
  }
}

// Decode a PaymentRequired payload from a 402 response.
//
// x402 v2 carries it base64-encoded in the PAYMENT-REQUIRED response header
// (the body is `{}`). Some proxies/deployments echo it in the body instead
// (v1-style `{ x402Version, accepts: [...] }`), so both are accepted.
export function decodePaymentRequired ({ headers = null, body = null } = {}) {
  const headerValue =
    getHeaderValue(headers, 'PAYMENT-REQUIRED') ||
    getHeaderValue(headers, 'X-PAYMENT-REQUIRED')

  if (headerValue) {
    return {
      paymentRequired: decodeBase64Json(headerValue, 'PAYMENT-REQUIRED header'),
      source: 'header'
    }
  }

  let parsedBody = body
  if (typeof parsedBody === 'string') {
    const trimmed = parsedBody.trim()
    parsedBody = null
    if (trimmed) {
      try {
        parsedBody = JSON.parse(trimmed)
      } catch {
        parsedBody = null
      }
    }
  }

  if (
    parsedBody &&
    typeof parsedBody === 'object' &&
    Array.isArray(parsedBody.accepts) &&
    parsedBody.accepts.length > 0
  ) {
    return {
      paymentRequired: {
        x402Version: 2,
        ...parsedBody
      },
      source: 'body'
    }
  }

  throw new Error(
    '402 response did not carry a PaymentRequired payload ' +
    '(no PAYMENT-REQUIRED header and no body.accepts array).'
  )
}

// Atomic USDC amount as a decimal string, or null when missing/invalid/zero.
export function normalizeAcceptAmount (accept) {
  const raw = accept?.amount ?? accept?.maxAmountRequired ?? accept?.value
  if (raw === undefined || raw === null || raw === '') return null
  const str = String(raw).trim()
  if (!/^[0-9]+$/.test(str)) return null
  if (BigInt(str) <= 0n) return null
  return str
}

export function describeAccepts (accepts = []) {
  return accepts
    .map(a => `${a?.scheme || '?'}@${a?.network || '?'}`)
    .join(', ')
}

// Pick the `exact` accept for the configured network. Fails closed on a
// malformed payTo, a non-positive amount, or a network mismatch — a payment
// client must never pay on the wrong chain or to a bogus address.
export function selectAcceptRequirement (paymentRequired, { network = DEFAULT_NETWORK, scheme = 'exact' } = {}) {
  const accepts = Array.isArray(paymentRequired?.accepts) ? paymentRequired.accepts : []
  if (accepts.length === 0) {
    throw new Error('PaymentRequired payload has no accepts array.')
  }

  const eligible = accepts.filter(accept =>
    accept &&
    accept.scheme === scheme &&
    isEvmAddress(accept.payTo) &&
    normalizeAcceptAmount(accept)
  )

  if (eligible.length === 0) {
    throw new Error(
      `No usable ${scheme} accept in the 402 response (need scheme, 0x payTo, amount > 0). ` +
      `Offered: ${describeAccepts(accepts) || 'none'}`
    )
  }

  const match = eligible.find(accept => accept.network === network)
  if (match) {
    return { ...match, amount: normalizeAcceptAmount(match) }
  }

  const offered = [...new Set(eligible.map(a => a.network))]
  throw new Error(
    `402 offers no ${scheme} accept for network ${network} (offered: ${offered.join(', ')}). ` +
    'Set X402_NETWORK to the stager\'s network.'
  )
}

// ── EIP-712 domain (EIP-3009 transferWithAuthorization) ─────────────────────

export function lookupEip712Domain (network, asset) {
  if (asset) {
    const byAsset = USDC_EIP712_BY_ASSET[String(asset).toLowerCase()]
    if (byAsset) return { ...byAsset }
  }
  const byNetwork = USDC_EIP712_DOMAINS[network]
  if (byNetwork) return { ...byNetwork }
  return null
}

export function hasEvmDomain (requirement) {
  return Boolean(requirement?.extra?.name && requirement?.extra?.version)
}

// Fill in extra.name/extra.version from the known USDC domain when a server's
// 402 accept omits them. Returns { requirement, patched }.
export function applyEvmDomainDefaults (requirement) {
  const extra = { ...(requirement?.extra || {}) }
  if (extra.name && extra.version) {
    return { requirement: { ...requirement, extra }, patched: false }
  }
  const domain = lookupEip712Domain(requirement?.network, requirement?.asset)
  if (!domain) {
    return { requirement: { ...requirement, extra }, patched: false }
  }
  if (!extra.name) extra.name = domain.name
  if (!extra.version) extra.version = domain.version
  return { requirement: { ...requirement, extra }, patched: true }
}

// ── Signer + x402 client wiring ─────────────────────────────────────────────

// viem is a nested dependency of @x402/evm (not hoisted to the repo root), so
// resolve it relative to @x402/evm rather than the repo root.
export async function loadViem () {
  const require = createRequire(import.meta.url)
  const evmEntry = require.resolve('@x402/evm/exact/client')
  const evmRequire = createRequire(evmEntry)

  const accountsUrl = pathToFileURL(evmRequire.resolve('viem/accounts')).href
  const viemUrl = pathToFileURL(evmRequire.resolve('viem')).href

  const [accounts, viem] = await Promise.all([import(accountsUrl), import(viemUrl)])
  return { accounts, viem }
}

// Build a ClientEvmSigner for @x402/evm/exact/client from a private key.
// signTypedData works fully offline; readContract needs BASE_RPC_URL and is
// only used by the Permit2 / EIP-2612 paths.
export async function createEvmSigner (privateKey, { rpcUrl = null } = {}) {
  const key = assertPrivateKey(privateKey)
  const { accounts, viem } = await loadViem()

  const account = accounts.privateKeyToAccount(key)
  const publicClient = rpcUrl
    ? viem.createPublicClient({ transport: viem.http(rpcUrl) })
    : null

  return {
    address: account.address,
    signTypedData: (typedData) => account.signTypedData(typedData),
    readContract: async (args) => {
      if (!publicClient) {
        throw new Error(
          'BASE_RPC_URL is required for the Permit2 / EIP-2612 readContract path. ' +
          'The USDC EIP-3009 path does not need it.'
        )
      }
      return publicClient.readContract(args)
    }
  }
}

// Wire x402Client + the EVM exact scheme + the HTTP header encoders.
export function createX402HttpClient (signer, { networks = [] } = {}) {
  if (!signer || !isEvmAddress(signer.address) || typeof signer.signTypedData !== 'function') {
    throw new Error('createX402HttpClient requires a signer with a 0x address and signTypedData().')
  }
  const coreClient = new X402Client()
  const schemeConfig = { signer }
  if (Array.isArray(networks) && networks.length > 0) schemeConfig.networks = networks
  registerExactEvmScheme(coreClient, schemeConfig)
  return new X402HTTPClient(coreClient)
}

// Build the PAYMENT-SIGNATURE header(s) for a PaymentRequired payload:
// select the exact accept, make sure the EIP-712 domain is present, sign the
// EIP-3009 authorization, and base64-encode the payment payload.
export async function buildPaymentSignatureHeaders (paymentRequired, { httpClient, network = DEFAULT_NETWORK, log = () => {} } = {}) {
  if (!httpClient || typeof httpClient.createPaymentPayload !== 'function') {
    throw new Error(
      'buildPaymentSignatureHeaders requires an x402 HTTP client (see createX402HttpClient).'
    )
  }

  const selected = selectAcceptRequirement(paymentRequired, { network })
  const { requirement, patched } = applyEvmDomainDefaults(selected)

  if (patched) {
    log(
      `[x402] 402 accept for ${requirement.network} omitted EIP-712 domain params ` +
      `(extra.name/version); using known USDC defaults "${requirement.extra.name}" v${requirement.extra.version}. ` +
      'The stager should include extra in its 402 or the facilitator rejects with missing_eip712_domain.'
    )
  }

  if (!hasEvmDomain(requirement)) {
    throw new Error(
      `Cannot sign an EIP-3009 authorization: the 402 accept for ${requirement.network} ` +
      `has no EIP-712 domain (extra.name/version) and asset ${requirement.asset} is not a known USDC contract.`
    )
  }

  // Narrow to the single selected accept so @x402/core picks exactly it.
  const narrowed = { ...paymentRequired, accepts: [requirement] }
  const paymentPayload = await httpClient.createPaymentPayload(narrowed)
  const headers = httpClient.encodePaymentSignatureHeader(paymentPayload)

  return {
    paymentPayload,
    headers,
    requirement,
    patchedDomain: patched
  }
}

// ── HTTP plumbing ───────────────────────────────────────────────────────────

export async function readResponseBody (response) {
  const text = await response.text()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export function decodeSettlementResponse (headers) {
  const value =
    getHeaderValue(headers, 'PAYMENT-RESPONSE') ||
    getHeaderValue(headers, 'X-PAYMENT-RESPONSE')
  if (!value) return null
  return decodeBase64Json(value, 'PAYMENT-RESPONSE header')
}

// axios-402-handler-style wrapper around fetch: send the request, and on a 402
// decode the PaymentRequired payload, pay it, retry with PAYMENT-SIGNATURE,
// and return the final response plus the settlement.
//
// deps: { fetchImpl?, httpClient?, network?, log? }
export async function x402Fetch (url, requestOptions = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new Error('No fetch implementation available (Node 18+ is required, or inject deps.fetchImpl).')
  }
  const log = deps.log || (() => {})
  const { headers: callerHeaders, ...rest } = requestOptions
  const baseHeaders = { ...(callerHeaders || {}) }

  log(`[x402] request ${rest.method || 'GET'} ${url} (unpaid)`)
  const first = await fetchImpl(url, { ...rest, headers: baseHeaders })
  const firstBody = await readResponseBody(first)

  if (first.status !== 402) {
    return {
      paid: false,
      status: first.status,
      ok: Boolean(first.ok),
      headers: first.headers,
      body: firstBody
    }
  }

  const { paymentRequired, source } = decodePaymentRequired({
    headers: first.headers,
    body: firstBody
  })
  log(`[x402] 402 Payment Required; PaymentRequired decoded from ${source}`)

  const {
    paymentPayload,
    headers: paymentHeaders,
    requirement,
    patchedDomain
  } = await buildPaymentSignatureHeaders(paymentRequired, {
    httpClient: deps.httpClient,
    network: deps.network,
    log
  })

  log(
    `[x402] paying ${requirement.amount} atomic USDC (${Number(requirement.amount) / 10 ** USDC_DECIMALS} USDC) ` +
    `to ${requirement.payTo} on ${requirement.network}; retrying with PAYMENT-SIGNATURE`
  )

  const second = await fetchImpl(url, {
    ...rest,
    headers: { ...baseHeaders, ...paymentHeaders }
  })
  const secondBody = await readResponseBody(second)
  const settlement = decodeSettlementResponse(second.headers)

  return {
    paid: true,
    status: second.status,
    ok: Boolean(second.ok),
    headers: second.headers,
    body: secondBody,
    firstStatus: first.status,
    paymentRequired,
    paymentPayload,
    requirement,
    patchedDomain,
    paymentSignatureHeaders: paymentHeaders,
    settlement
  }
}

// ── Discovery manifest ──────────────────────────────────────────────────────

export async function fetchX402Manifest (stagerUrl, { fetchImpl = globalThis.fetch } = {}) {
  const base = String(stagerUrl || '').trim().replace(/\/+$/, '')
  if (!base) throw new Error('STAGER_URL is required to fetch /.well-known/x402.')
  const url = `${base}/.well-known/x402`

  const response = await fetchImpl(url, { headers: { Accept: 'application/json' } })
  const body = await readResponseBody(response)
  if (!response.ok) {
    throw new Error(
      `GET ${url} failed with HTTP ${response.status}: ` +
      `${typeof body === 'string' ? body : JSON.stringify(body)}`
    )
  }
  return { manifest: body, status: response.status, url }
}

// Compact view of the discovery manifest for logging.
export function summarizeManifest (manifest) {
  const resource = manifest?.resources?.[0]
  const accepts = resource?.accepts?.[0] || {}
  return {
    x402Version: manifest?.x402Version,
    network: manifest?.network || accepts.network,
    facilitator: manifest?.facilitator?.url,
    resource: resource?.resource,
    scheme: accepts.scheme,
    dynamic: accepts.price?.dynamic,
    minimumUsdc: accepts.price?.minimum,
    currency: accepts.price?.currency,
    payTo: accepts.payTo,
    eip712: accepts.extra?.name ? `${accepts.extra.name} v${accepts.extra.version}` : null
  }
}

// ── Demo ────────────────────────────────────────────────────────────────────

// The demo an agent copies: manifest -> unpaid POST -> 402 -> pay -> retry ->
// claim receipt.
export async function main (env = process.env) {
  const cfg = resolveClientConfig(env)
  if (!cfg.stagerUrl) {
    throw new Error('STAGER_URL is required (e.g. https://file-stage.fullstack.cash).')
  }
  const privateKey = assertPrivateKey(cfg.privateKey)
  if (!cfg.cid || !cfg.filename) {
    throw new Error(
      'X402_DEMO_CID and X402_DEMO_FILENAME are required: upload a file with ' +
      'POST /ipfs/upload first, then pass the returned CID + filename.'
    )
  }

  console.log(`[x402 demo] stager: ${cfg.stagerUrl} (network ${cfg.network})`)

  const { manifest } = await fetchX402Manifest(cfg.stagerUrl)
  console.log('[x402 demo] /.well-known/x402 manifest:', JSON.stringify(summarizeManifest(manifest), null, 2))

  const signer = await createEvmSigner(privateKey, { rpcUrl: cfg.rpcUrl })
  console.log(`[x402 demo] paying wallet: ${signer.address}`)

  const httpClient = createX402HttpClient(signer, { networks: [cfg.network] })

  const claimUrl = `${cfg.stagerUrl}/ipfs/generatePinClaim`
  const claimRequest = {
    cid: cfg.cid,
    filename: cfg.filename
  }
  if (cfg.sizeInMb) claimRequest.sizeInMb = cfg.sizeInMb

  const result = await x402Fetch(
    claimUrl,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(claimRequest)
    },
    { httpClient, network: cfg.network, log: (msg) => console.log(msg) }
  )

  if (!result.paid) {
    console.error(
      `[x402 demo] expected a 402 then a paid retry, got HTTP ${result.status}: ` +
      `${JSON.stringify(result.body)}`
    )
    process.exitCode = 1
    return result
  }

  console.log('[x402 demo] PAYMENT-RESPONSE (settlement):', JSON.stringify(result.settlement, null, 2))
  console.log(`[x402 demo] final HTTP ${result.status}; claim receipt:`)
  console.log(JSON.stringify(result.body, null, 2))

  const receipt = result.body || {}
  console.log('[x402 demo] summary:')
  console.log(`  x402 payment ref : ${receipt.x402?.reference || '(not reported)'}`)
  console.log(`  x402 settle tx   : ${result.settlement?.transaction || '(not reported)'}`)
  console.log(`  BCH paymentTxid  : ${receipt.paymentTxid || '(missing)'}`)
  console.log(`  claimTxid        : ${receipt.claimTxid || '(missing)'}`)

  if (!result.ok) {
    console.error(`[x402 demo] paid request failed with HTTP ${result.status}`)
    process.exitCode = 1
  }

  return result
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
if (isMain) {
  main().catch(err => {
    console.error(`[x402 demo] FAILED: ${err.message}`)
    if (process.env.DEBUG) console.error(err)
    process.exitCode = 1
  })
}
