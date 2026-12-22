/* eslint-env mocha */
import { assert } from 'chai'

import {
  decodePaymentPayloadHeader,
  normalizePaymentPayload,
  extractX402PaymentFromGetHeader,
  extractX402Payment,
  validatePaymentCoversQuote,
  paymentRequiredError,
  atomicToUsdc
} from '../../../../src/lib/x402/payment-header.js'

const PAY_TO = '0x' + 'a'.repeat(40)
const OTHER_PAY_TO = '0x' + 'b'.repeat(40)

function encode (obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64')
}

function makePayment (overrides = {}) {
  return {
    x402Version: 2,
    scheme: 'exact',
    network: 'eip155:8453',
    payload: {
      signature: '0xsig',
      authorization: {
        from: '0x' + 'c'.repeat(40),
        to: PAY_TO,
        value: '15000',
        nonce: '0x' + 'd'.repeat(64),
        validBefore: '9999999999'
      }
    },
    ...overrides
  }
}

describe('#x402 payment header helpers', () => {
  describe('#decodePaymentPayloadHeader', () => {
    it('returns null for an empty header', () => {
      assert.isNull(decodePaymentPayloadHeader(''))
      assert.isNull(decodePaymentPayloadHeader(undefined))
    })

    it('decodes a base64 JSON payment payload', () => {
      const decoded = decodePaymentPayloadHeader(encode(makePayment()))
      assert.equal(decoded.x402Version, 2)
      assert.equal(decoded.payload.authorization.value, '15000')
    })

    it('throws on malformed JSON', () => {
      try {
        decodePaymentPayloadHeader(Buffer.from('not-json').toString('base64'))
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'not valid JSON')
      }
    })

    it('throws when the payload is not an object', () => {
      try {
        decodePaymentPayloadHeader(Buffer.from('"abc"').toString('base64'))
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'expected a JSON object')
      }
    })
  })

  describe('#normalizePaymentPayload', () => {
    it('extracts the amount, payer, payTo and nonce from an EIP-3009 payload', () => {
      const p = normalizePaymentPayload(makePayment())
      assert.equal(p.amountAtomic, '15000')
      assert.equal(p.to, PAY_TO)
      assert.equal(p.network, 'eip155:8453')
      assert.equal(p.scheme, 'exact')
      assert.equal(p.x402Version, 2)
      assert.isString(p.from)
      assert.isString(p.nonce)
    })

    it('supports hex values and permit2-style payloads', () => {
      const p = normalizePaymentPayload({
        payload: { permit2Authorization: { amount: '0x3a98', to: PAY_TO } }
      })
      // 0x3a98 === 15000
      assert.equal(p.amountAtomic, '15000')
      assert.equal(p.to, PAY_TO)
    })

    it('returns null for non-objects', () => {
      assert.isNull(normalizePaymentPayload(null))
      assert.isNull(normalizePaymentPayload('x'))
    })
  })

  describe('#extractX402PaymentFromGetHeader', () => {
    it('reads PAYMENT-SIGNATURE (case-insensitive)', () => {
      const header = encode(makePayment())
      const payment = extractX402PaymentFromGetHeader((name) => {
        if (name.toLowerCase() === 'payment-signature') return header
        return undefined
      })
      assert.equal(payment.amountAtomic, '15000')
    })

    it('falls back to x-payment', () => {
      const header = encode(makePayment())
      const payment = extractX402PaymentFromGetHeader((name) => {
        if (name.toLowerCase() === 'x-payment') return header
        return undefined
      })
      assert.equal(payment.amountAtomic, '15000')
    })

    it('returns null when no payment header is present', () => {
      assert.isNull(extractX402PaymentFromGetHeader(() => undefined))
      assert.isNull(extractX402PaymentFromGetHeader(null))
    })
  })

  describe('#extractX402Payment', () => {
    it('reads the header from a Koa context', () => {
      const header = encode(makePayment())
      const ctx = { get: (n) => (n.toLowerCase() === 'payment-signature' ? header : undefined) }
      const payment = extractX402Payment(ctx)
      assert.equal(payment.amountAtomic, '15000')
    })

    it('returns null for a context without headers', () => {
      assert.isNull(extractX402Payment({}))
    })
  })

  describe('#validatePaymentCoversQuote', () => {
    it('accepts a payment that covers the quote exactly', () => {
      const result = validatePaymentCoversQuote({
        payment: normalizePaymentPayload(makePayment()),
        requiredUsdcAtomic: '15000',
        requiredUsdc: 0.015,
        payTo: PAY_TO
      })
      assert.isTrue(result.covered)
      assert.equal(result.paidAtomic, '15000')
      assert.equal(result.shortfallAtomic, '0')
      assert.isNull(result.reason)
    })

    it('rejects an underpayment and reports the shortfall', () => {
      const result = validatePaymentCoversQuote({
        payment: normalizePaymentPayload(makePayment()),
        requiredUsdcAtomic: '20000',
        requiredUsdc: 0.02,
        payTo: PAY_TO
      })
      assert.isFalse(result.covered)
      assert.equal(result.shortfallAtomic, '5000')
      assert.include(result.reason, 'underpaid')
      assert.equal(result.paidUsdc, 0.015)
    })

    it('rejects a payment addressed to the wrong payTo', () => {
      const payment = normalizePaymentPayload(makePayment())
      const result = validatePaymentCoversQuote({
        payment,
        requiredUsdcAtomic: '15000',
        payTo: OTHER_PAY_TO
      })
      assert.isFalse(result.covered)
      assert.include(result.reason, 'addressed to')
    })

    it('rejects when the payment header is missing', () => {
      const result = validatePaymentCoversQuote({
        payment: null,
        requiredUsdcAtomic: '15000'
      })
      assert.isFalse(result.covered)
      assert.include(result.reason, 'missing x402 payment header')
    })

    it('rejects when the payment amount can not be determined', () => {
      const result = validatePaymentCoversQuote({
        payment: { amountAtomic: null },
        requiredUsdcAtomic: '15000'
      })
      assert.isFalse(result.covered)
      assert.include(result.reason, 'could not determine')
    })
  })

  describe('#paymentRequiredError', () => {
    it('creates an error with HTTP status 402', () => {
      const err = paymentRequiredError('pay up')
      assert.equal(err.message, 'pay up')
      assert.equal(err.status, 402)
    })
  })

  describe('#atomicToUsdc', () => {
    it('converts atomic units to USDC', () => {
      assert.equal(atomicToUsdc('15000'), 0.015)
      assert.isNull(atomicToUsdc(null))
    })
  })
})
