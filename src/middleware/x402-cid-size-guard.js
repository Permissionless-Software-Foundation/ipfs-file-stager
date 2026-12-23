/*
  x402 CID size guard pre-check.

  Mounted BEFORE the @x402/express payment middleware (after the pin-claim
  dedupe guard) so a CID-carrying request whose real size cannot be resolved
  never reaches the 402 gate. Without this guard, dynamicPrice() would fall
  back to the floor quote on a stat() failure/timeout and the client would sign
  the floor amount, only for generatePinClaim() to re-derive the real size and
  reject the payment as underpaying (the sign-then-422 loop).

  Behaviour:
    - POST /<apiPrefix>/generatePinClaim with a `cid` and NO declared
      sizeInMb (nor aliases, body or query): resolve the CID's size through the
      SAME cached resolver dynamicPrice() uses. On failure (stat error,
      timeout, unusable size, no stat accessor) respond 409 with a clear JSON
      body and do NOT call next(): no PAYMENT-REQUIRED header, no 402, no
      payment taken. On success the resolved size is cached, so the 402 quote
      reuses it without a second stat().
    - A request with a declared sizeInMb skips the stat entirely (declared path
      stays as-is; the handler still prices against the real CID size).
    - Everything else (other paths, methods, missing cid, manifest/well-known)
      falls through untouched.

  Fail-closed on purpose for CID-carrying requests: falling through would let
  the floor quote recreate the loop this guard exists to break.
*/

import { extractDeclaredSizeInMb } from '../config/x402.js'

function normalizePrefix (prefix) {
  const raw = String(prefix || '/ipfs').trim() || '/ipfs'
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  return withSlash.endsWith('/') ? withSlash.slice(0, -1) : withSlash
}

function sizeLookupFailureBody (cid) {
  return {
    success: false,
    status: 409,
    code: 'CID_NOT_STAGED',
    message: `CID ${cid} is not staged (size unknown) — POST /ipfs/upload first, then request a quote. No payment taken.`
  }
}

export function createX402CidSizeGuardMiddleware (opts = {}) {
  const cfg = opts.config || {}
  const targetPath = `${normalizePrefix(opts.apiPrefix || cfg.apiPrefix)}/generatePinClaim`
  const resolveSizeBytes = typeof opts.resolveSizeBytes === 'function'
    ? opts.resolveSizeBytes
    : null

  return async function x402CidSizeGuardMiddleware (ctx, next) {
    if (!ctx || ctx.method !== 'POST') return next()

    const rawPath = ctx.path || ctx.request?.path || ''
    const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath
    if (path !== targetPath) return next()

    const body = ctx.request?.body
    const cid = body && typeof body === 'object' ? body.cid : undefined
    if (!cid || typeof cid !== 'string') return next()
    const trimmedCid = cid.trim()
    if (!trimmedCid) return next()

    const query = ctx.request?.query || ctx.query || {}

    // Declared size: the pre-check must not stat. The declared path is
    // unchanged and the handler still validates against the real CID size.
    if (extractDeclaredSizeInMb(body, query) > 0) return next()

    if (!resolveSizeBytes) {
      // No resolver wired at all: we cannot affirmatively determine the size,
      // so do not let the request reach the floor-quote fallback.
      ctx.status = 409
      ctx.body = sizeLookupFailureBody(trimmedCid)
      return
    }

    try {
      await resolveSizeBytes(trimmedCid)
    } catch (err) {
      if (typeof opts.warn === 'function') {
        opts.warn(
          `[x402] size pre-check failed for CID ${trimmedCid}: ${err?.message || err}. ` +
          'Rejecting before the 402 gate (no payment taken).'
        )
      }
      ctx.status = 409
      ctx.body = sizeLookupFailureBody(trimmedCid)
      return
    }

    return next()
  }
}

export default createX402CidSizeGuardMiddleware
