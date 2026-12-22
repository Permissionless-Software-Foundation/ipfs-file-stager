/* eslint-env mocha */
import { assert } from 'chai'

import { getPaymentReference, sha256 } from '../../../../src/lib/x402/payment-reference.js'

describe('#x402 payment reference', () => {
  it('prefers the authorization nonce from a raw payload', () => {
    const ref = getPaymentReference({
      x402Version: 2,
      payload: { authorization: { nonce: '0xabc123' } }
    })
    assert.equal(ref, '0xabc123')
  })

  it('reads the nonce from a normalized payment object', () => {
    const ref = getPaymentReference({ nonce: '  0xdef  ' })
    assert.equal(ref, '0xdef')
  })

  it('falls back to a deterministic signature hash', () => {
    const payment = { payload: { signature: '0xsig' } }
    const ref = getPaymentReference(payment)
    assert.equal(ref, `sig:${sha256('0xsig')}`)
    assert.equal(ref, getPaymentReference(payment))
  })

  it('falls back to a deterministic authorization hash', () => {
    const payment = {
      x402Version: 2,
      scheme: 'exact',
      network: 'eip155:8453',
      payload: {
        authorization: {
          from: '0xfrom',
          to: '0xto',
          value: '11000',
          validBefore: '999'
        }
      }
    }

    const ref = getPaymentReference(payment)
    assert.match(ref, /^auth:[0-9a-f]{64}$/)
    assert.equal(ref, getPaymentReference(payment))

    const differentAmount = JSON.parse(JSON.stringify(payment))
    differentAmount.payload.authorization.value = '22000'
    assert.notEqual(getPaymentReference(differentAmount), ref)
  })

  it('handles normalized payment objects without a nonce', () => {
    const ref = getPaymentReference({
      scheme: 'exact',
      network: 'eip155:8453',
      from: '0xa',
      to: '0xb',
      amountAtomic: '11000',
      validBefore: '999'
    })
    assert.match(ref, /^auth:[0-9a-f]{64}$/)
  })

  it('returns null when there is nothing to identify the payment', () => {
    assert.isNull(getPaymentReference(null))
    assert.isNull(getPaymentReference(undefined))
    assert.isNull(getPaymentReference('nope'))
    assert.isNull(getPaymentReference({}))
    assert.isNull(getPaymentReference({ nonce: '   ' }))
  })
})
