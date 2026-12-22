/*
  Shared CID size resolver for the x402 layer.

  Both the pre-payment gate (x402-cid-size-guard) and dynamicPrice() need the
  real byte size of a CID. They share ONE resolver instance so a successful
  pre-check stat() is reused by the 402 quote (no double stat), and so both
  paths apply the same timeout, per-CID cache, and in-flight dedupe.

  resolveSizeBytes(cid) throws on any failure (no stat accessor, stat error,
  timeout, unusable size). Callers decide what a failure means: the pre-check
  rejects the request with no payment taken; dynamicPrice keeps its last-resort
  floor fallback for the non-CID/manifest path.
*/

const DEFAULT_SIZE_LOOKUP_TIMEOUT_MS = 5000
const DEFAULT_SIZE_CACHE_TTL_MS = 5 * 60 * 1000
const DEFAULT_SIZE_CACHE_MAX_ENTRIES = 500

function positiveNumber (value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function readUseCases (opts) {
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

// Resolve a stat-by-CID function from the options, or null when no accessor is
// wired. The getUseCases() accessor is read lazily on every lookup, so this
// works before the use-cases are initialized at boot.
export function resolveStatFn (opts) {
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

export function createCidSizeResolver (opts = {}) {
  const statFn = typeof opts.statFn === 'function' ? opts.statFn : resolveStatFn(opts)
  const statTimeoutMs = positiveNumber(opts.statTimeoutMs, DEFAULT_SIZE_LOOKUP_TIMEOUT_MS)
  const sizeCacheTtlMs = positiveNumber(opts.sizeCacheTtlMs, DEFAULT_SIZE_CACHE_TTL_MS)
  const sizeCacheMaxEntries = positiveNumber(
    opts.sizeCacheMaxEntries,
    DEFAULT_SIZE_CACHE_MAX_ENTRIES
  )
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now()
  const sizeCache = opts.sizeCache instanceof Map ? opts.sizeCache : new Map()
  const pendingSizeLookups = new Map()

  function hasStat () {
    return typeof statFn === 'function'
  }

  // Resolve the real byte size for a CID. Throws on any failure.
  async function resolveSizeBytes (cid) {
    if (!hasStat()) {
      throw new Error(`no stat() accessor available to resolve CID ${cid}`)
    }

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

  return {
    hasStat,
    resolveSizeBytes,
    sizeCache
  }
}

export default createCidSizeResolver
