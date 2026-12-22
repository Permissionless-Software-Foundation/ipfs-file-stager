/* eslint-env mocha */
import { assert } from 'chai'

import {
  recordPaymentFacilitator,
  getPaymentFacilitator,
  clearPaymentFacilitator,
  resetPaymentFacilitatorRegistry,
  paymentFacilitatorRegistrySize
} from '../../../../src/lib/x402/facilitator-attribution.js'

describe('#facilitator-attribution', () => {
  beforeEach(() => resetPaymentFacilitatorRegistry())
  afterEach(() => resetPaymentFacilitatorRegistry())

  it('records and reads back the facilitator for a payment reference', () => {
    assert.isTrue(recordPaymentFacilitator('nonce-1', 'cdp'))
    assert.equal(getPaymentFacilitator('nonce-1'), 'cdp')
    assert.equal(paymentFacilitatorRegistrySize(), 1)
  })

  it('accepts entry objects, trims references, and ignores blanks', () => {
    assert.isTrue(recordPaymentFacilitator('  nonce-2  ', { key: 'dexter', name: 'Dexter' }))
    assert.equal(getPaymentFacilitator('nonce-2'), 'dexter')

    assert.isFalse(recordPaymentFacilitator('', 'cdp'))
    assert.isFalse(recordPaymentFacilitator('nonce-3', ''))
    assert.isFalse(recordPaymentFacilitator(null, null))
    assert.isNull(getPaymentFacilitator(''))
  })

  it('clears a single reference', () => {
    recordPaymentFacilitator('nonce-4', 'payai')
    assert.isTrue(clearPaymentFacilitator('nonce-4'))
    assert.isNull(getPaymentFacilitator('nonce-4'))
    assert.isFalse(clearPaymentFacilitator('nonce-4'))
  })

  it('evicts the oldest entries once maxEntries is reached', () => {
    recordPaymentFacilitator('a', 'cdp', 2)
    recordPaymentFacilitator('b', 'dexter', 2)
    recordPaymentFacilitator('c', 'payai', 2)

    assert.equal(paymentFacilitatorRegistrySize(), 2)
    assert.isNull(getPaymentFacilitator('a'))
    assert.equal(getPaymentFacilitator('b'), 'dexter')
    assert.equal(getPaymentFacilitator('c'), 'payai')
  })
})
