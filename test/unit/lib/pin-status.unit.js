/*
  Unit tests for src/lib/pin-status.js (derivePinStatus).
*/

// Public npm libraries
import { assert } from 'chai'

// Unit under test (uut)
import { derivePinStatus, PIN_STATUS } from '../../../src/lib/pin-status.js'

describe('#pin-status', () => {
  it('should derive pinned only when the claim is validated and the data is pinned', () => {
    assert.equal(derivePinStatus({ dataPinned: true, validClaim: true }), PIN_STATUS.PINNED)
  })

  it('should derive awaiting-pin for a validated claim not yet pinned', () => {
    assert.equal(derivePinStatus({ dataPinned: false, validClaim: true }), PIN_STATUS.AWAITING_PIN)
  })

  it('should derive pending while validation has not finished (null/undefined)', () => {
    assert.equal(derivePinStatus({ dataPinned: true, validClaim: null }), PIN_STATUS.PENDING)
    assert.equal(derivePinStatus({ dataPinned: true }), PIN_STATUS.PENDING)
  })

  it('should derive rejected when validClaim is false, even if dataPinned is true (PS010 §2.4)', () => {
    assert.equal(derivePinStatus({ dataPinned: true, validClaim: false }), PIN_STATUS.REJECTED)
  })

  it('should tolerate an empty/undefined document', () => {
    assert.equal(derivePinStatus(), PIN_STATUS.PENDING)
    assert.equal(derivePinStatus(null), PIN_STATUS.PENDING)
  })
})
