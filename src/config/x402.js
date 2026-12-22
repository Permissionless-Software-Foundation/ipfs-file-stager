/*
  x402 (USDC on Base) payment-layer configuration.

  Facilitator registry, CDP JWT auth, bazaar discovery extension, and the
  dynamic council-priced route configuration for @x402/core 2.6.0.

  Pricing is NEVER a flat constant: the route's `accepts.price` and
  `accepts.payTo` are DynamicPrice / DynamicPayTo functions (HTTPRequestContext
  => value) supplied by the PricingProvider use-case and this config module.
*/

import config from '../../config/index.js'
import { generateJwt } from '@coinbase/cdp-sdk/auth'
import { declareDiscoveryExtension } from '@x402/extensions/bazaar'
import { PricingProvider } from '../use-cases/pricing-provider.js'
import {
  computeRequiredUsdcAtomic,
  resolveRequiredSatsBCH
} from '../lib/x402/quote.js'

const DEFAULT_DESCRIPTION = 'Access to protected ipfs-file-stager resources'
const DEFAULT_TIMEOUT_SECONDS = 120

// CID size lookups (IPFS stat) performed while quoting a 402 response.
const DEFAULT_SIZE_LOOKUP_TIMEOUT_MS = 5000
const DEFAULT_SIZE_CACHE_TTL_MS = 5 * 60 * 1000
const DEFAULT_SIZE_CACHE_MAX_ENTRIES = 500

// Canonical Base USDC contracts, used only when X402_USDC_ASSET is unset. The
// price returned by DynamicPrice carries an explicit AssetAmount, so a wrong
// asset can never be silently substituted by the scheme.
const USDC_ASSETS = {
  'eip155:8453': '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  'eip155:84532': '0x036CbD53842c5426634e7929541eC2318f3dCF7e'
}

// EIP-712 domain parameters for the canonical Base USDC contracts. The
// @x402/evm exact scheme REQUIRES `extra.name` + `extra.version` in the 402
// payment requirements: the client signs an EIP-3009
// transferWithAuthorization with this domain, and the facilitator verifies the
// signature against the same values. Without them a client can not build a
// valid payment payload (and the facilitator rejects with
// `missing_eip712_domain`).
const USDC_EIP712_DOMAINS = {
  'eip155:8453': { name: 'USD Coin', version: '2' },
  'eip155:84532': { name: 'USDC', version: '2' }
}

const USDC_EIP712_BY_ASSET = {
  '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': { name: 'USD Coin', version: '2' },
  '0x036cbd53842c5426634e7929541ec2318f3dcf7e': { name: 'USDC', version: '2' }
}

// Resolve the EIP-712 domain (name/version) for a USDC asset on a network.
// Matches the asset contract first, then the network default. Returns {} when
// nothing is known, so callers can fail closed.
export function resolveUsdcEip712Extra (network, asset) {
  if (asset) {
    const byAsset = USDC_EIP712_BY_ASSET[String(asset).toLowerCase()]
    if (byAsset) return { ...byAsset }
  }
  const byNetwork = USDC_EIP712_DOMAINS[network]
  if (byNetwork) return { ...byNetwork }
  return {}
}

const FACILITATORS = {
  cdp: {
    name: 'Coinbase CDP',
    url: 'https://api.cdp.coinbase.com/platform/v2/x402',
    requiresAuth: true,
    authType: 'jwt'
  },
  dexter: {
    name: 'Dexter',
    url: 'https://x402.dexter.cash',
    requiresAuth: false,
    authType: 'none'
  },
  payai: {
    name: 'PayAI',
    url: 'https://facilitator.payai.network',
    requiresAuth: false,
    authType: 'none'
  }
}

export function assertEvmPayTo (payTo) {
  if (typeof payTo !== 'string' || !/^0x[a-fA-F0-9]{40}$/.test(payTo)) {
    throw new Error(
      'X402_USDC_PAYTO_ADDRESS must be a 0x-prefixed 40-hex EVM address (Base USDC settlement).'
    )
  }
}

// Resolve the configured USDC collection address (payTo). Fails closed.
export function getX402PayTo () {
  const payTo = (config.x402?.usdcPayToAddress || '').trim()
  if (!payTo) {
    throw new Error('X402_USDC_PAYTO_ADDRESS is required for x402 v2 payTo.')
  }
  assertEvmPayTo(payTo)
  return payTo
}

// Resolve the USDC asset contract for the configured network, unless the
// operator explicitly set X402_USDC_ASSET.
export function resolveUsdcAsset (network) {
  const explicit = (config.x402?.usdcAssetAddress || '').trim()
  if (explicit) return explicit
  const asset = USDC_ASSETS[network]
  if (!asset) {
    throw new Error(`No default USDC asset known for network ${network}. Set X402_USDC_ASSET.`)
  }
  return asset
}

function apiPrefixWithSlash (apiPrefix) {
  const prefix = apiPrefix || config.apiPrefix || '/ipfs'
  const normalized = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
  return normalized.startsWith('/') ? normalized : `/${normalized}`
}

// Extract the requested file size (in MB) from an @x402/core HTTPRequestContext.
// Accepts the request body (master's `sizeInMb` plus the legacy
// `fileSizeInMegabytes` / `fileSizeMb` aliases) or the query string.
export function extractSizeInMbFromContext (context) {
  const body = typeof context?.adapter?.getBody === 'function'
    ? context.adapter.getBody()
    : null

  const candidates = []
  if (body && typeof body === 'object') {
    candidates.push(body.sizeInMb, body.fileSizeInMegabytes, body.fileSizeMb)
  }
  if (typeof context?.adapter?.getQueryParams === 'function') {
    const query = context.adapter.getQueryParams() || {}
    candidates.push(query.sizeInMb, query.fileSizeInMegabytes, query.fileSizeMb)
  }

  for (const candidate of candidates) {
    const size = Number(candidate)
    if (Number.isFinite(size) && size > 0) return size
  }

  // No declared size: dynamicPrice() will try to resolve the real size from
  // the CID via stat(), then fall back to the minimum charge.
  return 0
}

// Extract the requested CID from an @x402/core HTTPRequestContext. Accepts the
// request body or the query string. Returns null when no usable CID is present.
export function extractCidFromContext (context) {
  const body = typeof context?.adapter?.getBody === 'function'
    ? context.adapter.getBody()
    : null

  const candidates = []
  if (body && typeof body === 'object') {
    candidates.push(body.cid)
  }
  if (typeof context?.adapter?.getQueryParams === 'function') {
    const query = context.adapter.getQueryParams() || {}
    candidates.push(query.cid)
  }

  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const cid = candidate.trim()
    if (cid && cid.length <= 256) return cid
  }

  return null
}

function positiveNumber (value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function readUseCases (opts) {
  if (typeof opts.getUseCases === 'function') {
    try {
      return opts.getUseCases()
    } catch {
      return null
    }
  }
  if (opts.getUseCases && typeof opts.getUseCases === 'object') return opts.getUseCases
  if (opts.useCases && typeof opts.useCases === 'object') return opts.useCases
  return null
}

function resolveStatFn (opts) {
  if (typeof opts.stat === 'function') {
    return async function statByCid (cid) {
      return opts.stat({ cid })
    }
  }

  const hasUseCases = typeof opts.getUseCases === 'function' ||
    (opts.getUseCases && typeof opts.getUseCases === 'object') ||
    (opts.useCases && typeof opts.useCases === 'object')
  if (!hasUseCases) return null

  return async function statByCid (cid) {
    const ipfsUseCases = readUseCases(opts)?.ipfs
    if (!ipfsUseCases || typeof ipfsUseCases.stat !== 'function') {
      throw new Error('IPFS use-case stat() is not available')
    }
    return ipfsUseCases.stat({ cid })
  }
}

function withTimeout (promise, ms, label) {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`stat() timed out after ${ms}ms for ${label}`))
    }, ms)
    if (timer && typeof timer.unref === 'function') timer.unref()
  })

  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer))
}

// Build a DynamicPrice function (HTTPRequestContext => AssetAmount).
//
// Sizing order:
//   1. A client-declared size (sizeInMb / aliases, body or query) is used as an
//      optimisation. The handler still prices against the real CID size.
//   2. Otherwise, if the request carries a CID and a stat()/getUseCases()
//      accessor is wired, the real file size is resolved from IPFS (bounded by
//      a timeout and cached in memory per CID).
//   3. If any lookup fails (no CID, stat error, timeout), fall back to the
//      existing floor quote and log a warning; never fail the request here.
//
// The amount is max(sizeQuote, USDC cover of the sats the handler will spend),
// matching generatePinClaim()'s requiredUsdcAtomic so a client that signs the
// 402 quote is never rejected as underpaying.
export function buildDynamicPrice (opts = {}) {
  const pricingProvider = opts.pricingProvider || new PricingProvider({ config })
  const network = opts.network || config.x402?.network
  const statFn = resolveStatFn(opts)
  const statTimeoutMs = positiveNumber(opts.statTimeoutMs, DEFAULT_SIZE_LOOKUP_TIMEOUT_MS)
  const sizeCacheTtlMs = positiveNumber(opts.sizeCacheTtlMs, DEFAULT_SIZE_CACHE_TTL_MS)
  const sizeCacheMaxEntries = positiveNumber(
    opts.sizeCacheMaxEntries,
    DEFAULT_SIZE_CACHE_MAX_ENTRIES
  )
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now()
  const warn = typeof opts.warn === 'function'
    ? opts.warn
    : (...args) => console.warn(...args)
  const sizeCache = opts.sizeCache instanceof Map ? opts.sizeCache : new Map()
  const pendingSizeLookups = new Map()

  function getRequiredSatsBCH () {
    if (typeof opts.requiredSatsBCH === 'function') return opts.requiredSatsBCH
    const fromUseCases = readUseCases(opts)?.ipfs?.requiredSatsBCH
    if (typeof fromUseCases === 'function') return fromUseCases
    return resolveRequiredSatsBCH()
  }

  async function lookupFileSizeBytes (cid) {
    const now = nowFn()
    const cached = sizeCache.get(cid)
    if (cached && cached.expiresAt > now) return cached.bytes
    if (cached) sizeCache.delete(cid)

    if (pendingSizeLookups.has(cid)) return pendingSizeLookups.get(cid)

    const lookup = (async () => {
      const stats = await withTimeout(statFn(cid), statTimeoutMs, cid)
      const bytes = Number(stats?.fileSize ?? stats?.fileSizeBytes ?? stats?.size)
      if (!Number.isFinite(bytes) || bytes <= 0) {
        throw new Error(`stat() returned no usable file size for CID ${cid}`)
      }

      sizeCache.set(cid, { bytes, expiresAt: nowFn() + sizeCacheTtlMs })
      while (sizeCache.size > sizeCacheMaxEntries) {
        const oldestKey = sizeCache.keys().next().value
        sizeCache.delete(oldestKey)
      }

      return bytes
    })()

    pendingSizeLookups.set(cid, lookup)
    try {
      return await lookup
    } finally {
      pendingSizeLookups.delete(cid)
    }
  }

  return async function dynamicPrice (context) {
    const sizeInMb = extractSizeInMbFromContext(context)
    let fileSizeBytes = sizeInMb > 0 ? Math.ceil(sizeInMb * 1e6) : 0

    if (!(sizeInMb > 0)) {
      const cid = extractCidFromContext(context)
      if (!cid) {
        warn('[x402] no sizeInMb declared and no cid in request; quoting the minimum charge.')
      } else if (!statFn) {
        warn(`[x402] no stat() accessor available to resolve CID ${cid}; quoting the minimum charge.`)
      } else {
        try {
          const resolvedBytes = await lookupFileSizeBytes(cid)
          if (resolvedBytes > 0) fileSizeBytes = resolvedBytes
        } catch (err) {
          warn(`[x402] failed to resolve size for CID ${cid}: ${err.message || err}. Quoting the minimum charge.`)
        }
      }
    }

    const quote = await pricingProvider.priceRequestBytes(fileSizeBytes)
    let amount = String(quote.usdcAtomic)

    if (fileSizeBytes > 0) {
      try {
        const parity = await computeRequiredUsdcAtomic({
          pricingProvider,
          fileSizeBytes,
          sizeQuote: quote,
          requiredSatsBCH: getRequiredSatsBCH()
        })
        amount = parity.requiredUsdcAtomic
      } catch (err) {
        warn(`[x402] failed to compute the sats-cover quote for ${fileSizeBytes} bytes: ${err.message || err}. Using the size quote.`)
      }
    }

    const asset = resolveUsdcAsset(network)

    return {
      amount,
      asset,
      // EIP-712 domain params, so the client can sign the EIP-3009
      // transferWithAuthorization and the facilitator can verify it.
      extra: resolveUsdcEip712Extra(network, asset)
    }
  }
}

// Build a DynamicPayTo function (HTTPRequestContext => 0x address).
export function buildDynamicPayTo () {
  return function dynamicPayTo () {
    return getX402PayTo()
  }
}

// Resolve the protected route pattern. Defaults to the pin-claim generation
// endpoint derived from apiPrefix; X402_ROUTE_PATTERN can override it.
export function resolveProtectedRoute (apiPrefix) {
  const explicit = (config.x402?.routePattern || '').trim()
  if (explicit) return explicit
  return `POST ${apiPrefixWithSlash(apiPrefix)}/generatePinClaim`
}

export function buildX402Routes (apiPrefix, opts = {}) {
  const prefixWithSlash = apiPrefixWithSlash(apiPrefix)

  const network = config.x402?.network
  if (!network) throw new Error('x402 network is required (set X402_NETWORK).')

  // Validate the payTo address eagerly, so a bad deployment fails at startup
  // rather than on the first paid request.
  getX402PayTo()

  const pricingProvider = opts.pricingProvider || new PricingProvider({ config })
  const dynamicPrice = buildDynamicPrice({
    pricingProvider,
    network,
    stat: opts.stat,
    getUseCases: opts.getUseCases,
    useCases: opts.useCases,
    requiredSatsBCH: opts.requiredSatsBCH,
    statTimeoutMs: opts.statTimeoutMs,
    sizeCacheTtlMs: opts.sizeCacheTtlMs,
    sizeCacheMaxEntries: opts.sizeCacheMaxEntries,
    sizeCache: opts.sizeCache,
    nowFn: opts.nowFn,
    warn: opts.warn
  })
  const dynamicPayTo = buildDynamicPayTo()

  const routeKey = opts.routePattern || resolveProtectedRoute(apiPrefix)
  const minChargeUsdc = config.x402?.minChargeUsdc

  const entry = {
    accepts: [
      {
        scheme: 'exact',
        payTo: dynamicPayTo,
        price: dynamicPrice,
        network,
        maxTimeoutSeconds: DEFAULT_TIMEOUT_SECONDS
      }
    ],
    description: `${DEFAULT_DESCRIPTION} (dynamic council pricing in USDC on Base, min ${minChargeUsdc} USDC)`,
    mimeType: 'application/json'
  }

  if (config.x402?.bazaarEnabled) {
    entry.extensions = declareDiscoveryExtension({
      output: {
        example: {
          service: 'ipfs-file-stager',
          apiPrefix: prefixWithSlash,
          description: 'IPFS file staging for PSF File Pinning (x402 USDC on Base)'
        }
      }
    })
  }

  return {
    [routeKey]: entry
  }
}

export const DEFAULT_MULTI_FACILITATORS = ['cdp', 'dexter', 'payai']

export function getFacilitatorHttpUrl (key) {
  const k = String(key || 'cdp').trim().toLowerCase()
  if (k === 'dexter') return 'https://x402.dexter.cash'
  if (k === 'payai') {
    return (process.env.PAYAI_FACILITATOR_URL || 'https://facilitator.payai.network')
      .trim()
      .replace(/\/$/, '')
  }
  return 'https://api.cdp.coinbase.com/platform/v2/x402'
}

export function resolvePrimaryFacilitatorKey () {
  const primaryRaw = (
    process.env.PRIMARY_FACILITATOR ||
    config.x402?.primaryFacilitator ||
    'cdp'
  ).trim().toLowerCase()
  return FACILITATORS[primaryRaw] ? primaryRaw : 'cdp'
}

export function getActiveFacilitatorKeys () {
  const primary = resolvePrimaryFacilitatorKey()

  // config.x402.activeFacilitators is parsed from ACTIVE_FACILITATORS env at
  // config load; re-read the env so tests and runtime overrides work.
  const rawEnv = (process.env.ACTIVE_FACILITATORS || '').trim()
  let fromEnv
  if (rawEnv) {
    fromEnv = rawEnv.split(',').map(s => s.trim().toLowerCase()).filter(k => FACILITATORS[k])
  } else if (Array.isArray(config.x402?.activeFacilitators)) {
    fromEnv = config.x402.activeFacilitators.filter(k => FACILITATORS[k])
  } else {
    fromEnv = []
  }

  if (fromEnv.length === 0) {
    return [primary]
  }
  const rest = fromEnv.filter(k => k !== primary)
  return [primary, ...new Set(rest)]
}

export function getFacilitatorConnectionOptions () {
  const keys = getActiveFacilitatorKeys()
  return keys.map(key => {
    const cfg = getFacilitatorConfig(key)
    const url =
      keys.length === 1 ? config.x402.facilitatorUrl : getFacilitatorHttpUrl(key)
    return {
      key,
      name: cfg.name,
      url,
      requiresAuth: Boolean(cfg.requiresAuth)
    }
  })
}

export function getX402Settings () {
  return {
    enabled: Boolean(config.x402?.enabled),
    bazaarEnabled: Boolean(config.x402?.bazaarEnabled),
    activeFacilitatorKeys: getActiveFacilitatorKeys(),
    facilitatorUrl: config.x402?.facilitatorUrl,
    primaryFacilitator: config.x402?.primaryFacilitator || 'cdp',
    network: config.x402?.network,
    usdcPayToAddress: config.x402?.usdcPayToAddress,
    minChargeUsdc: config.x402?.minChargeUsdc,
    spotRateUrl: config.x402?.spotRateUrl,
    spotBuffer: config.x402?.spotBuffer,
    protectedRoute: resolveProtectedRoute(config.apiPrefix),
    facilitators: FACILITATORS
  }
}

export function getX402WellKnownManifest (apiPrefix) {
  const prefixWithSlash = apiPrefixWithSlash(apiPrefix)

  const network = config.x402?.network
  if (!network) throw new Error('x402 network is required (set X402_NETWORK).')

  const payTo = getX402PayTo()
  const minChargeUsdc = config.x402?.minChargeUsdc

  let eip712Extra = {}
  try {
    eip712Extra = resolveUsdcEip712Extra(network, resolveUsdcAsset(network))
  } catch {
    // Manifest generation must not fail on an unknown custom asset; the 402
    // quote (buildDynamicPrice) still carries the extra when it is known.
    eip712Extra = {}
  }

  return {
    x402Version: 2,
    network,
    facilitator: {
      url: config.x402.facilitatorUrl
    },
    resources: [
      {
        resource: `${prefixWithSlash}/*`,
        type: 'http',
        x402Version: 2,
        accepts: [
          {
            scheme: 'exact',
            network,
            price: {
              dynamic: true,
              minimum: minChargeUsdc,
              currency: 'USDC',
              description: 'council satsPerMb x ceil(bytes/1MB), converted at the BCH/USD spot rate with buffer'
            },
            payTo,
            maxTimeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
            description: `${DEFAULT_DESCRIPTION} (dynamic council pricing in USDC on Base, min ${minChargeUsdc} USDC)`,
            mimeType: 'application/json',
            extra: eip712Extra
          }
        ]
      }
    ]
  }
}

export function getX402AgentAuthPricing () {
  const x402 = config.x402
  if (!x402?.enabled || !x402.usdcPayToAddress || !x402.network) return null
  try {
    assertEvmPayTo(x402.usdcPayToAddress)
  } catch {
    return null
  }
  return {
    scheme: 'exact',
    x402Version: 2,
    network: x402.network,
    payTo: x402.usdcPayToAddress,
    minChargeUsdc: x402.minChargeUsdc,
    facilitatorUrl: x402.facilitatorUrl
  }
}

// CDP JWT auth headers for the facilitator endpoints. When either CDP key is
// missing, empty header objects are returned (the CDP facilitator will reject
// the call, but non-CDP facilitators work without auth).
export async function createAuthHeader (deps = {}) {
  const signJwt = deps.generateJwt || generateJwt
  const id = config.x402?.facilitatorKeyId
  const secret = config.x402?.facilitatorSecretKey
  if (!id || !secret) {
    return {
      verify: {},
      settle: {},
      supported: {}
    }
  }

  const verifyToken = await signJwt({
    apiKeyId: id,
    apiKeySecret: secret,
    requestMethod: 'POST',
    requestHost: 'api.cdp.coinbase.com',
    requestPath: '/platform/v2/x402/verify'
  })
  const settleToken = await signJwt({
    apiKeyId: id,
    apiKeySecret: secret,
    requestMethod: 'POST',
    requestHost: 'api.cdp.coinbase.com',
    requestPath: '/platform/v2/x402/settle'
  })
  const supportedToken = await signJwt({
    apiKeyId: id,
    apiKeySecret: secret,
    requestMethod: 'GET',
    requestHost: 'api.cdp.coinbase.com',
    requestPath: '/platform/v2/x402/supported'
  })

  return {
    verify: {
      Authorization: `Bearer ${verifyToken}`
    },
    settle: {
      Authorization: `Bearer ${settleToken}`
    },
    supported: {
      Authorization: `Bearer ${supportedToken}`
    }
  }
}

export function getFacilitatorConfig (name = 'cdp') {
  const key = String(name || 'cdp').trim().toLowerCase()
  return FACILITATORS[key] || FACILITATORS.cdp
}

export function facilitatorRequiresAuth (name = 'cdp') {
  const key = String(name || 'cdp').trim().toLowerCase()
  const cfg = FACILITATORS[key]
  return cfg ? cfg.requiresAuth : false
}
