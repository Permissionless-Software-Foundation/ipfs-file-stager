/*
  Bounded in-process registry recording which facilitator handled a payment.

  The settlement ledger links USDC-in to BCH-out per payment reference
  (W1 design note §4). The middleware verifies the payment with a facilitator
  before generatePinClaim() runs, so this registry lets the ledger record the
  facilitator that actually handled the payment without changing the x402
  middleware request contract.

  This is attribution only (not security state): replay protection lives in the
  persisted settlement ledger.
*/

const DEFAULT_MAX_ENTRIES = 2000

const attributionByReference = new Map()

function normalizeReference (reference) {
  if (reference === undefined || reference === null) return null
  const str = String(reference).trim()
  return str || null
}

function normalizeFacilitator (facilitator) {
  if (facilitator === undefined || facilitator === null) return null
  if (typeof facilitator === 'string') return facilitator.trim() || null
  if (typeof facilitator === 'object') {
    return facilitator.key || facilitator.name || facilitator.url || null
  }
  return String(facilitator)
}

export function recordPaymentFacilitator (reference, facilitator, maxEntries = DEFAULT_MAX_ENTRIES) {
  const ref = normalizeReference(reference)
  const name = normalizeFacilitator(facilitator)
  if (!ref || !name) return false

  // Refresh insertion order so the oldest entry is evicted first.
  if (attributionByReference.has(ref)) {
    attributionByReference.delete(ref)
  }
  attributionByReference.set(ref, name)

  while (attributionByReference.size > maxEntries) {
    const oldest = attributionByReference.keys().next().value
    attributionByReference.delete(oldest)
  }

  return true
}

export function getPaymentFacilitator (reference) {
  const ref = normalizeReference(reference)
  if (!ref) return null
  return attributionByReference.get(ref) || null
}

export function clearPaymentFacilitator (reference) {
  const ref = normalizeReference(reference)
  if (!ref) return false
  return attributionByReference.delete(ref)
}

export function resetPaymentFacilitatorRegistry () {
  attributionByReference.clear()
}

export function paymentFacilitatorRegistrySize () {
  return attributionByReference.size
}
