/*
  x402 payment header decoding + payment -> price validation helpers.

  The @x402/express middleware verifies the client's PAYMENT-SIGNATURE header
  with the facilitator BEFORE the Koa handler runs, but it settles only AFTER
  the handler produces a successful response. The handler therefore validates
  the verified payment amount against the size-based quote before it funds the
  BCH pin claim: an underpayment is rejected with a 402, so the middleware
  flushes the error response without ever settling the payment.
*/

const USDC_DECIMALS = 6
const USDC_SCALE = 10 ** USDC_DECIMALS

// Headers that may carry the base64-encoded x402 payment payload.
export const X402_PAYMENT_HEADERS = ['payment-signature', 'x-payment']

export function decodePaymentPayloadHeader (headerValue) {
  if (typeof headerValue !== 'string' || headerValue.trim() === '') return null

  let decoded
  try {
    decoded = Buffer.from(headerValue.trim(), 'base64').toString('utf8')
  } catch (err) {
    throw new Error(`Malformed x402 payment header: ${err.message}`)
  }

  let parsed
  try {
    parsed = JSON.parse(decoded)
  } catch (err) {
    throw new Error('Malformed x402 payment header: not valid JSON.')
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Malformed x402 payment header: expected a JSON object.')
  }

  return parsed
}

// Pull the atomic amount (USDC base units) out of the scheme-specific payload.
function extractAmountAtomic (paymentPayload) {
  const payload = paymentPayload?.payload || {}
  const candidates = [
    payload?.authorization?.value,
    payload?.permit2Authorization?.amount,
    payload?.permit2Authorization?.value,
    payload?.amount,
    payload?.value
  ]

  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue
    // Accept decimal strings, numbers, or hex quantities.
    const str = String(candidate).trim()
    if (/^0x[0-9a-fA-F]+$/.test(str)) {
      return BigInt(str).toString()
    }
    if (/^[0-9]+$/.test(str)) {
      return str
    }
  }

  return null
}

// Normalize a decoded payment payload into the fields the stager needs.
export function normalizePaymentPayload (paymentPayload) {
  if (!paymentPayload || typeof paymentPayload !== 'object') return null
  const payload = paymentPayload.payload || {}

  const authorization = payload.authorization || payload.permit2Authorization || {}

  return {
    x402Version: paymentPayload.x402Version || null,
    scheme: paymentPayload.scheme || null,
    network: paymentPayload.network || null,
    amountAtomic: extractAmountAtomic(paymentPayload),
    from: authorization.from || null,
    to: authorization.to || null,
    nonce: authorization.nonce || null,
    validBefore: authorization.validBefore || null
  }
}

// Read + normalize the x402 payment from any getHeader(name) accessor.
export function extractX402PaymentFromGetHeader (getHeader) {
  if (typeof getHeader !== 'function') return null

  for (const name of X402_PAYMENT_HEADERS) {
    const value = getHeader(name) || getHeader(name.toUpperCase())
    if (value) {
      const decoded = decodePaymentPayloadHeader(Array.isArray(value) ? value[0] : value)
      return normalizePaymentPayload(decoded)
    }
  }

  return null
}

// Koa-context convenience wrapper.
export function extractX402Payment (ctx) {
  return extractX402PaymentFromGetHeader((name) => ctx?.get?.(name))
}

export function atomicToUsdc (atomic) {
  if (atomic === undefined || atomic === null) return null
  try {
    const value = Number(atomic)
    return value / USDC_SCALE
  } catch (err) {
    return null
  }
}

// Payment -> price validation. The verified x402 amount must cover the
// size-based USDC quote, and (when present in the payload) payTo must match the
// configured collection address.
export function validatePaymentCoversQuote (inObj = {}) {
  const { payment, requiredUsdcAtomic, requiredUsdc, payTo } = inObj

  const requiredAtomic = String(requiredUsdcAtomic ?? '0')

  if (!payment) {
    return {
      covered: false,
      reason: 'missing x402 payment header',
      paidAtomic: '0',
      requiredAtomic,
      shortfallAtomic: requiredAtomic
    }
  }

  if (payment.amountAtomic === null || payment.amountAtomic === undefined) {
    return {
      covered: false,
      reason: 'could not determine the x402 payment amount',
      paidAtomic: '0',
      requiredAtomic,
      shortfallAtomic: requiredAtomic
    }
  }

  if (payTo && payment.to && String(payment.to).toLowerCase() !== String(payTo).toLowerCase()) {
    return {
      covered: false,
      reason: `x402 payment is addressed to ${payment.to}, expected ${payTo}`,
      paidAtomic: payment.amountAtomic,
      requiredAtomic,
      shortfallAtomic: requiredAtomic
    }
  }

  const paid = BigInt(payment.amountAtomic)
  const required = BigInt(requiredAtomic)

  if (paid < required) {
    return {
      covered: false,
      reason: `x402 payment underpaid: paid ${atomicToUsdc(paid.toString())} USDC, required ${requiredUsdc ?? atomicToUsdc(requiredAtomic)} USDC`,
      paidAtomic: paid.toString(),
      requiredAtomic,
      shortfallAtomic: (required - paid).toString(),
      paidUsdc: atomicToUsdc(paid.toString()),
      requiredUsdc: requiredUsdc ?? atomicToUsdc(requiredAtomic)
    }
  }

  return {
    covered: true,
    reason: null,
    paidAtomic: paid.toString(),
    requiredAtomic,
    shortfallAtomic: '0',
    paidUsdc: atomicToUsdc(paid.toString()),
    requiredUsdc: requiredUsdc ?? atomicToUsdc(requiredAtomic)
  }
}

export function paymentRequiredError (message) {
  const err = new Error(message)
  err.status = 402
  return err
}
