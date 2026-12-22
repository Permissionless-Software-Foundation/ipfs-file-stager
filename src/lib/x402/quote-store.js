/*
  In-memory quote authority for the x402 replay window.

  The 402 DynamicPrice middleware quotes a USDC amount for a request's CID.
  The client signs that exact amount and presents it in PAYMENT-SIGNATURE.
  Between the 402 and the handler, the BCH/USD spot rate (or the council
  sats/MB rate) can tick, so the handler's fresh computation can differ from
  the quote the client was given (e.g. 20 atomic = 0.1% drift). A client can
  not fix that by retrying, so the stager records the amount it actually
  quoted for each CID and the handler accepts a payment that covers the
  recorded quote while it is still within the replay window.

  The store is bounded (max entries, oldest evicted) and every entry expires
  after ttlMs. A missing or expired record means the handler falls back to the
  freshly computed required amount (current behaviour).

  Both the middleware (src/config/x402.js buildDynamicPrice) and the handler
  (src/use-cases/ipfs-use-cases.js generatePinClaim) default to the same
  module-level `defaultQuoteStore` singleton, so they share one store in the
  running server with no extra wiring. Tests can inject a fresh store via
  `createQuoteStore()` and/or call `clear()`.
*/

// 12 minutes: comfortably above the maxTimeoutSeconds (120s) of a 402 quote
// plus client/facilitator latency, so a legitimate payment is never rejected
// for a price tick, while a stale quote can not be reused indefinitely.
export const DEFAULT_QUOTE_TTL_MS = 12 * 60 * 1000
export const DEFAULT_QUOTE_MAX_ENTRIES = 500

function positiveNumber (value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function createQuoteStore (opts = {}) {
  const ttlMs = positiveNumber(opts.ttlMs, DEFAULT_QUOTE_TTL_MS)
  const maxEntries = Math.floor(
    positiveNumber(opts.maxEntries, DEFAULT_QUOTE_MAX_ENTRIES)
  )
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now()
  const quotes = new Map()

  // Drop expired entries. Cheap: the map is bounded to maxEntries.
  function prune (now) {
    for (const [cid, entry] of quotes) {
      if (now - entry.ts >= ttlMs) quotes.delete(cid)
    }
  }

  // Record the amount (USDC atomic, as a decimal string) quoted for a CID.
  // Ignores unusable inputs; never throws.
  function record (cid, amountAtomic) {
    if (typeof cid !== 'string' || cid.trim() === '') return
    if (amountAtomic === undefined || amountAtomic === null || amountAtomic === '') return
    let normalized
    try {
      normalized = BigInt(String(amountAtomic)).toString()
    } catch {
      return
    }
    if (BigInt(normalized) <= 0n) return

    const now = nowFn()
    const key = cid.trim()

    // Refresh insertion order so the bounded map evicts the oldest quote.
    quotes.delete(key)
    quotes.set(key, { amountAtomic: normalized, ts: now })

    while (quotes.size > maxEntries) {
      const oldestKey = quotes.keys().next().value
      quotes.delete(oldestKey)
    }
  }

  // Look up the recorded quote for a CID. Returns { amountAtomic, ts } or null
  // when there is no record or the record has expired.
  function lookup (cid) {
    if (typeof cid !== 'string' || cid.trim() === '') return null
    const key = cid.trim()
    const entry = quotes.get(key)
    if (!entry) return null

    if (nowFn() - entry.ts >= ttlMs) {
      quotes.delete(key)
      return null
    }

    return { amountAtomic: entry.amountAtomic, ts: entry.ts }
  }

  function clear () {
    quotes.clear()
  }

  function size () {
    return quotes.size
  }

  return { record, lookup, clear, size, prune, ttlMs, maxEntries }
}

// Process-wide default store shared by the 402 middleware and the handler.
export const defaultQuoteStore = createQuoteStore()

export default defaultQuoteStore
