/*
  Shared x402 quote math.

  The 402 DynamicPrice middleware and the generatePinClaim handler must agree on
  the required USDC amount, otherwise a client that signs the 402 quote gets a
  422 after the payment has already been verified. Both compute:

    requiredUsdcAtomic = max(
      priceRequestBytes(fileSizeBytes).usdcAtomic,
      usdcForSats(requiredSatsBCH({ fileSizeBytes, satsPerMb })).usdcAtomic
    )

  Pricing policy (Chris decision 2026-12-23):
    - BCH/PS010 core stays: the stager pays requiredSatsBCH(...) in sats.
    - USDC = $0.02/MB pro-rated by bytes (usdcAtomic from priceRequestBytes),
      with the $0.01 minimum charge already applied there.
    - Floored at the PS010 cost cover (usdcForSats(requiredSatsBCH)), so USDC
      never prices below the sats the stager actually spends on the BCH claim.
      The max() below lets the cover win whenever it exceeds the $0.02/MB meter.
*/

import PSFFPP from 'psffpp'

// Compare USDC atomic amounts as integers (they can exceed Number.MAX_SAFE_INTEGER).
export function maxUsdcAtomic (...amounts) {
  let max = null
  for (const amount of amounts) {
    if (amount === null || amount === undefined || amount === '') continue
    let value
    try {
      value = BigInt(String(amount))
    } catch {
      continue
    }
    if (max === null || value > max) max = value
  }
  return max === null ? null : String(max)
}

// Compare USDC atomic amounts as integers and return the smallest.
// Returns null when no usable amount is supplied.
export function minUsdcAtomic (...amounts) {
  let min = null
  for (const amount of amounts) {
    if (amount === null || amount === undefined || amount === '') continue
    let value
    try {
      value = BigInt(String(amount))
    } catch {
      continue
    }
    if (min === null || value < min) min = value
  }
  return min === null ? null : String(min)
}

// Resolve the PS010 fee schedule helper, preferring an injected one (the
// IpfsUseCases carries a client-side copy from psffpp).
export function resolveRequiredSatsBCH (candidate) {
  if (typeof candidate === 'function') return candidate
  if (typeof PSFFPP?.requiredSatsBCH === 'function') return PSFFPP.requiredSatsBCH
  return null
}

// Compute the required USDC quote for a file size. When `satsRequired` is not
// supplied it is derived from the fee schedule using the council satsPerMb
// rate (from `satsPerMb` or the size quote). `sizeQuote` can be precomputed so
// callers do not pay for priceRequestBytes() twice.
export async function computeRequiredUsdcAtomic (inObj = {}) {
  const { pricingProvider, fileSizeBytes } = inObj
  if (!pricingProvider || typeof pricingProvider.priceRequestBytes !== 'function') {
    throw new Error('computeRequiredUsdcAtomic() requires a pricingProvider with priceRequestBytes()')
  }

  const sizeQuote = inObj.sizeQuote || await pricingProvider.priceRequestBytes(fileSizeBytes)

  let satsRequired = null
  if (
    inObj.satsRequired !== undefined &&
    inObj.satsRequired !== null &&
    inObj.satsRequired !== ''
  ) {
    const parsed = Number(inObj.satsRequired)
    if (Number.isFinite(parsed) && parsed >= 0) satsRequired = parsed
  }

  if (
    satsRequired === null &&
    typeof fileSizeBytes === 'number' &&
    Number.isFinite(fileSizeBytes) &&
    fileSizeBytes >= 0
  ) {
    const satsPerMbRaw = inObj.satsPerMb !== undefined && inObj.satsPerMb !== null
      ? inObj.satsPerMb
      : sizeQuote?.satsPerMb
    const satsPerMb = Number(satsPerMbRaw)
    const requiredSatsBCH = resolveRequiredSatsBCH(inObj.requiredSatsBCH)
    if (requiredSatsBCH && Number.isFinite(satsPerMb) && satsPerMb > 0) {
      satsRequired = requiredSatsBCH({ fileSizeBytes, satsPerMb })
    }
  }

  let satsCover = null
  if (satsRequired !== null && typeof pricingProvider.usdcForSats === 'function') {
    satsCover = await pricingProvider.usdcForSats(satsRequired)
  }

  const requiredUsdcAtomic = maxUsdcAtomic(sizeQuote?.usdcAtomic, satsCover?.usdcAtomic) ||
    String(sizeQuote?.usdcAtomic)

  return { sizeQuote, satsCover, satsRequired, requiredUsdcAtomic }
}
