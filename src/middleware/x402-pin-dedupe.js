/*
  x402 pin-claim dedupe pre-check.

  Mounted BEFORE the @x402/express payment middleware so a CID that already has
  a valid pin claim never reaches the 402 gate: the request returns 200 with
  the existing claim instead of asking for (and settling) a second USDC
  payment for the same content-addressed file.

  Fail-open: if the lookup is unavailable, errors, or cannot affirmatively
  identify a valid existing claim, the request falls through to the normal
  paid flow. A lookup failure must never make a pin claim free.
*/

function normalizePrefix (prefix) {
  const raw = String(prefix || '/ipfs').trim() || '/ipfs'
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  return withSlash.endsWith('/') ? withSlash.slice(0, -1) : withSlash
}

export function createX402PinDedupeMiddleware (opts = {}) {
  const cfg = opts.config || {}
  const getUseCases = opts.getUseCases || (() => opts.useCases)
  const targetPath = `${normalizePrefix(opts.apiPrefix || cfg.apiPrefix)}/generatePinClaim`

  return async function x402PinDedupeMiddleware (ctx, next) {
    if (!ctx || ctx.method !== 'POST') return next()

    const rawPath = ctx.path || ctx.request?.path || ''
    const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath
    if (path !== targetPath) return next()

    const body = ctx.request?.body
    const cid = body && typeof body === 'object' ? body.cid : undefined
    if (!cid || typeof cid !== 'string') return next()

    let useCases
    try {
      useCases = typeof getUseCases === 'function' ? getUseCases() : undefined
    } catch (err) {
      // App not initialized yet: fall through to the normal path.
      return next()
    }

    const ipfs = useCases?.ipfs
    if (!ipfs || typeof ipfs.checkAlreadyPinned !== 'function') return next()

    let result
    try {
      result = await ipfs.checkAlreadyPinned({ cid })
    } catch (err) {
      // Fail open to the paid path.
      return next()
    }

    if (result && result.alreadyPinned) {
      ctx.status = 200
      ctx.body = result
      return
    }

    // Broadcast-but-not-yet-confirmed claim: this stager already settled a pin
    // claim for the CID, or has a claim_pending record (async claim in flight),
    // or a claim-phase failure (funded but unclaimed), inside the dedupe TTL.
    // Return 200 with the pending claim instead of charging a second time. This
    // runs before the x402 gate, so it works with no PAYMENT-SIGNATURE header
    // and sets no PAYMENT-REQUIRED / PAYMENT-RESPONSE headers.
    if (result && result.claimPending) {
      ctx.status = 200
      ctx.body = {
        success: true,
        alreadyPinned: false,
        claimPending: true,
        cid: result.cid || cid,
        ...(result.claimTxid ? { claimTxid: result.claimTxid } : {}),
        ...(result.paymentTxid ? { paymentTxid: result.paymentTxid } : {}),
        ...(result.claimFailed ? { claimFailed: true } : {})
      }
      return
    }

    return next()
  }
}

export default createX402PinDedupeMiddleware
