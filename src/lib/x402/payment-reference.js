/*
  Stable payment reference helpers for x402 payments.

  A payment reference uniquely identifies one x402 payment authorization. The
  EIP-3009 authorization nonce is the canonical reference. When a payload does
  not carry a nonce (legacy/permit2 shapes), a deterministic hash of the
  authorization fields is used instead, so replay protection and facilitator
  affinity still work.
*/

import { createHash } from 'crypto'

function sha256 (value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function nonceFrom (payment) {
  const candidates = [
    payment.nonce,
    payment.payload?.authorization?.nonce,
    payment.payload?.permit2Authorization?.nonce,
    payment.authorization?.nonce
  ]

  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue
    const str = String(candidate).trim()
    if (str) return str
  }

  return null
}

function signatureFrom (payment) {
  const sig = payment.payload?.signature || payment.signature
  if (typeof sig === 'string' && sig.trim()) return sig.trim()
  return null
}

function canonicalAuthorization (payment) {
  const auth = payment.payload?.authorization ||
    payment.payload?.permit2Authorization ||
    payment.authorization ||
    {}

  const fields = [
    payment.network || payment.payload?.network || '',
    payment.scheme || payment.payload?.scheme || '',
    auth.from || payment.from || '',
    auth.to || payment.to || '',
    auth.value ?? auth.amount ?? payment.amountAtomic ?? '',
    auth.validBefore ?? payment.validBefore ?? ''
  ]

  return fields.join('|')
}

// Return a stable reference for a raw or normalized x402 payment payload.
// Returns null when there is not enough information to identify the payment.
export function getPaymentReference (payment) {
  if (!payment || typeof payment !== 'object') return null

  const nonce = nonceFrom(payment)
  if (nonce) return nonce

  const signature = signatureFrom(payment)
  if (signature) return `sig:${sha256(signature)}`

  const auth = payment.payload?.authorization ||
    payment.payload?.permit2Authorization ||
    payment.authorization

  if (auth) return `auth:${sha256(canonicalAuthorization(payment))}`

  // Normalized payment objects (as produced by normalizePaymentPayload) have
  // their fields at the top level.
  if (payment.amountAtomic !== undefined || payment.from || payment.to) {
    return `auth:${sha256(canonicalAuthorization(payment))}`
  }

  return null
}

export { sha256 }
