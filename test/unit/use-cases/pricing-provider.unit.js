/* eslint-env mocha */
import { assert } from 'chai'
import sinon from 'sinon'

import { PricingProvider, parseSpotRateUsdPerBch } from '../../../src/use-cases/pricing-provider.js'

const PAYOUT_ADDRESS = 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr'

function makeConfig (overrides = {}) {
  return {
    pinServiceUrl: 'https://pin.example.com',
    x402: {
      spotRateUrl: 'https://price-api.example.com/BCH-USD',
      spotBuffer: 1.1,
      minChargeUsdc: 0.01,
      pricingCacheTtlSeconds: 60,
      spotCacheTtlSeconds: 60,
      ...overrides
    }
  }
}

describe('#PricingProvider', () => {
  let sandbox

  beforeEach(() => {
    sandbox = sinon.createSandbox()
  })

  afterEach(() => sandbox.restore())

  describe('#constructor', () => {
    it('uses the injected quote source and axios', () => {
      const config = makeConfig()
      const axios = { get: sandbox.stub() }
      const getQuote = () => Promise.resolve({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })
      const uut = new PricingProvider({ config, axios, getQuote })
      assert.equal(uut.config, config)
      assert.equal(uut.axios, axios)
      assert.equal(uut.getQuoteFn, getQuote)
    })
  })

  describe('#getSatsPerMb', () => {
    it('reads satsPerMb from the pin-service payment-address endpoint', async () => {
      const axios = { get: sandbox.stub().resolves({ data: { address: PAYOUT_ADDRESS, satsPerMb: 5700 } }) }
      const uut = new PricingProvider({ config: makeConfig(), axios })

      const rate = await uut.getSatsPerMb()

      assert.equal(rate, 5700)
      assert.isTrue(axios.get.calledOnceWith('https://pin.example.com/ipfs/payment-address'))
    })

    it('uses the injected quote source when provided', async () => {
      const axios = { get: sandbox.stub() }
      const getQuote = sandbox.stub().resolves({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })
      const uut = new PricingProvider({ config: makeConfig(), axios, getQuote })

      const rate = await uut.getSatsPerMb()

      assert.equal(rate, 2000)
      assert.isTrue(getQuote.calledOnce)
      assert.isFalse(axios.get.called)
    })

    it('fails closed when PIN_SERVICE_URL is not configured', async () => {
      const uut = new PricingProvider({ config: makeConfig(), axios: { get: sandbox.stub() } })
      uut.config.pinServiceUrl = ''
      try {
        await uut.getSatsPerMb()
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'PIN_SERVICE_URL is not configured')
      }
    })

    it('fails closed when the pin-service is unreachable', async () => {
      const axios = { get: sandbox.stub().rejects(new Error('connection refused')) }
      const uut = new PricingProvider({ config: makeConfig(), axios })
      try {
        await uut.getSatsPerMb()
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Failed to get a pin price')
      }
    })

    it('fails closed when the pin-service omits a payout address', async () => {
      const axios = { get: sandbox.stub().resolves({ data: { satsPerMb: 2000 } }) }
      const uut = new PricingProvider({ config: makeConfig(), axios })
      try {
        await uut.getSatsPerMb()
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'did not return a payout address')
      }
    })

    it('fails closed on a non-numeric satsPerMb', async () => {
      const axios = { get: sandbox.stub().resolves({ data: { address: PAYOUT_ADDRESS, satsPerMb: '5700' } }) }
      const uut = new PricingProvider({ config: makeConfig(), axios })
      try {
        await uut.getSatsPerMb()
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'no usable satsPerMb rate')
      }
    })
  })

  describe('#getSpotRateUsdPerBch', () => {
    it('parses the Coinbase spot shape and caches the rate', async () => {
      const axios = { get: sandbox.stub().resolves({ data: { data: { amount: '512.34', base: 'BCH', currency: 'USD' } } }) }
      let now = 1000000
      const uut = new PricingProvider({ config: makeConfig(), axios, nowFn: () => now })

      const first = await uut.getSpotRateUsdPerBch()
      const second = await uut.getSpotRateUsdPerBch()

      assert.equal(first, 512.34)
      assert.equal(second, 512.34)
      assert.isTrue(axios.get.calledOnce, 'spot rate should be cached within the TTL')

      // Advance past the 60s TTL.
      now += 61000
      await uut.getSpotRateUsdPerBch()
      assert.isTrue(axios.get.calledTwice, 'spot rate should refresh after the TTL')
    })

    it('fails closed when X402_SPOT_RATE_URL is not configured', async () => {
      const uut = new PricingProvider({ config: makeConfig({ spotRateUrl: '' }), axios: { get: sandbox.stub() } })
      try {
        await uut.getSpotRateUsdPerBch()
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'X402_SPOT_RATE_URL is not configured')
      }
    })

    it('fails closed when the price API is unreachable', async () => {
      const axios = { get: sandbox.stub().rejects(new Error('timeout')) }
      const uut = new PricingProvider({ config: makeConfig(), axios })
      try {
        await uut.getSpotRateUsdPerBch()
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Failed to get the BCH/USD spot rate')
      }
    })

    it('fails closed when the price API returns an unusable body', async () => {
      const axios = { get: sandbox.stub().resolves({ data: { nonsense: true } }) }
      const uut = new PricingProvider({ config: makeConfig(), axios })
      try {
        await uut.getSpotRateUsdPerBch()
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'did not return a usable BCH/USD rate')
      }
    })
  })

  describe('#parseSpotRateUsdPerBch', () => {
    it('accepts numbers, numeric strings, and common price-API shapes', () => {
      assert.equal(parseSpotRateUsdPerBch(500), 500)
      assert.equal(parseSpotRateUsdPerBch('500.5'), 500.5)
      assert.equal(parseSpotRateUsdPerBch({ data: { amount: '512.34' } }), 512.34)
      assert.equal(parseSpotRateUsdPerBch({ amount: 480 }), 480)
      assert.equal(parseSpotRateUsdPerBch({ price: 499 }), 499)
      assert.equal(parseSpotRateUsdPerBch({ usd: 501 }), 501)
      assert.equal(parseSpotRateUsdPerBch({ rates: { usd: 502 } }), 502)
      assert.equal(parseSpotRateUsdPerBch({ 'bitcoin-cash': { usd: 503 } }), 503)
      assert.equal(parseSpotRateUsdPerBch({ result: { amount: '504' } }), 504)
      assert.isNull(parseSpotRateUsdPerBch({ foo: 'bar' }))
      assert.isNull(parseSpotRateUsdPerBch(null))
      assert.isNull(parseSpotRateUsdPerBch({ price: -1 }))
    })
  })

  describe('#usdcForSats', () => {
    it('converts sats to USDC at the spot rate with the buffer', async () => {
      const axios = {
        get: sandbox.stub().resolves({ data: { data: { amount: '500' } } }) // $500/BCH
      }
      const uut = new PricingProvider({
        config: makeConfig({ spotBuffer: 1.1, minChargeUsdc: 0.01 }),
        axios
      })

      // 100,000 sats = 0.001 BCH -> $0.50 -> x1.1 = $0.55
      const result = await uut.usdcForSats(100000)

      assert.equal(result.usdPerBch, 500)
      assert.equal(result.buffer, 1.1)
      assert.closeTo(result.usdc, 0.55, 1e-9)
      assert.equal(result.usdcAtomic, '550000')
      assert.isFalse(result.minChargeApplied)
    })

    it('applies the minimum charge floor for dust-sized amounts', async () => {
      const axios = { get: sandbox.stub().resolves({ data: { amount: '500' } }) }
      const uut = new PricingProvider({
        config: makeConfig({ spotBuffer: 1.1, minChargeUsdc: 0.02 }),
        axios
      })

      // 546 sats -> ~$0.003 -> floored at $0.02
      const result = await uut.usdcForSats(546)

      assert.isTrue(result.minChargeApplied)
      assert.equal(result.usdc, 0.02)
      assert.equal(result.usdcAtomic, '20000')
    })

    it('rounds the atomic amount UP so the quote never drifts below the cost', async () => {
      const axios = { get: sandbox.stub().resolves({ data: { amount: '501' } }) }
      const uut = new PricingProvider({
        config: makeConfig({ spotBuffer: 1, minChargeUsdc: 0.01 }),
        axios
      })

      // 1 sat = 501/1e8 USD = 0.00000501 -> floored anyway, use 200000 sats
      // 200,000 sats = 0.002 BCH -> $1.002 -> 1002000 atomic exactly
      const result = await uut.usdcForSats(200000)
      assert.equal(result.usdcAtomic, '1002000')

      // 546 sats at 501 -> ~$0.0027 -> below min charge
      const tiny = await uut.usdcForSats(546)
      assert.equal(tiny.minChargeApplied, true)

      // 10,000 sats = 0.0001 BCH -> $0.0501 -> 50100 atomic
      const mid = await uut.usdcForSats(10000)
      assert.equal(mid.usdcAtomic, '50100')
    })

    it('rejects a bad sats input', async () => {
      const uut = new PricingProvider({ config: makeConfig(), axios: { get: sandbox.stub() } })
      try {
        await uut.usdcForSats('1000')
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'finite number >= 0')
      }
    })
  })

  describe('#priceRequestBytes', () => {
    it('prices 1 MB at council satsPerMb, converted to USDC', async () => {
      const axios = {
        get: sandbox.stub().callsFake(async (url) => {
          if (url.includes('payment-address')) {
            return { data: { address: PAYOUT_ADDRESS, satsPerMb: 5700 } }
          }
          return { data: { data: { amount: '500' } } }
        })
      }
      const uut = new PricingProvider({
        config: makeConfig({ spotBuffer: 1, minChargeUsdc: 0.01 }),
        axios
      })

      const quote = await uut.priceRequestBytes(1000000)

      assert.equal(quote.satsPerMb, 5700)
      assert.equal(quote.mbUnits, 1)
      assert.equal(quote.satsRequired, 5700)
      // 5700 sats = 0.000057 BCH -> $0.0285
      assert.equal(quote.usdcAtomic, '28500')
      assert.isFalse(quote.dustFloorApplied)
    })

    it('rounds the size up to whole MB units: ceil(bytes / 1MB)', async () => {
      const axios = {
        get: sandbox.stub().callsFake(async (url) => {
          if (url.includes('payment-address')) {
            return { data: { address: PAYOUT_ADDRESS, satsPerMb: 5700 } }
          }
          return { data: { amount: '500' } }
        })
      }
      const uut = new PricingProvider({
        config: makeConfig({ spotBuffer: 1, minChargeUsdc: 0.01 }),
        axios
      })

      const quote = await uut.priceRequestBytes(1000001)

      assert.equal(quote.mbUnits, 2)
      assert.equal(quote.satsRequired, 11400)
      assert.equal(quote.usdcAtomic, '57000')
    })

    it('floors the sats quote at the BCH dust limit (546 sats)', async () => {
      const axios = {
        get: sandbox.stub().callsFake(async (url) => {
          if (url.includes('payment-address')) {
            return { data: { address: PAYOUT_ADDRESS, satsPerMb: 100 } }
          }
          return { data: { amount: '500' } }
        })
      }
      const uut = new PricingProvider({
        config: makeConfig({ spotBuffer: 1, minChargeUsdc: 0.01 }),
        axios
      })

      const quote = await uut.priceRequestBytes(10)

      assert.equal(quote.mbUnits, 1)
      assert.equal(quote.satsRequired, 546)
      assert.isTrue(quote.dustFloorApplied)
      // 546 sats is below the $0.01 min charge -> floored in USDC
      assert.isTrue(quote.minChargeApplied)
      assert.equal(quote.usdcAtomic, '10000')
    })

    it('applies the buffer multiplier on top of the spot rate', async () => {
      const axios = {
        get: sandbox.stub().callsFake(async (url) => {
          if (url.includes('payment-address')) {
            return { data: { address: PAYOUT_ADDRESS, satsPerMb: 2000 } }
          }
          return { data: { amount: '500' } }
        })
      }
      const uut = new PricingProvider({
        config: makeConfig({ spotBuffer: 1.25, minChargeUsdc: 0.01 }),
        axios
      })

      const quote = await uut.priceRequestBytes(1000000)

      // 2000 sats = 0.00002 BCH -> $0.01 x 1.25 = $0.0125
      assert.equal(quote.satsRequired, 2000)
      assert.equal(quote.usdcAtomic, '12500')
    })

    it('caches the council satsPerMb rate within the TTL and refetches after', async () => {
      let now = 5000000
      const getQuote = sandbox.stub().resolves({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })
      const axios = { get: sandbox.stub().resolves({ data: { amount: '500' } }) }
      const uut = new PricingProvider({
        config: makeConfig({ pricingCacheTtlSeconds: 60 }),
        axios,
        getQuote,
        nowFn: () => now
      })

      await uut.priceRequestBytes(1000000)
      await uut.priceRequestBytes(1000000)
      assert.isTrue(getQuote.calledOnce, 'satsPerMb should be cached')

      now += 61000
      await uut.priceRequestBytes(1000000)
      assert.isTrue(getQuote.calledTwice, 'satsPerMb should refresh after the TTL')
    })

    it('invalidateCache() drops both caches', async () => {
      const getQuote = sandbox.stub().resolves({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })
      const axios = { get: sandbox.stub().resolves({ data: { amount: '500' } }) }
      const uut = new PricingProvider({ config: makeConfig(), axios, getQuote })

      await uut.priceRequestBytes(1000000)
      assert.isNotNull(uut.satsCache)
      assert.isNotNull(uut.spotCache)

      uut.invalidateCache('sats')
      assert.isNull(uut.satsCache)
      assert.isNotNull(uut.spotCache)

      uut.invalidateCache('spot')
      assert.isNull(uut.spotCache)

      uut.invalidateCache()
      assert.isNull(uut.satsCache)
      assert.isNull(uut.spotCache)
    })

    it('priceRequest() aliases priceRequestBytes()', async () => {
      const getQuote = sandbox.stub().resolves({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })
      const axios = { get: sandbox.stub().resolves({ data: { amount: '500' } }) }
      const uut = new PricingProvider({ config: makeConfig(), axios, getQuote })

      const quote = await uut.priceRequest({ fileSizeBytes: 2000000 })

      assert.equal(quote.mbUnits, 2)
      assert.equal(quote.satsRequired, 4000)
    })

    it('fails closed on a bad byte size', async () => {
      const uut = new PricingProvider({ config: makeConfig(), axios: { get: sandbox.stub() } })
      try {
        await uut.priceRequestBytes('1MB')
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'finite number >= 0')
      }
    })

    it('propagates a failure to reach the council pricing source', async () => {
      const getQuote = sandbox.stub().rejects(new Error('pin-service down'))
      const uut = new PricingProvider({ config: makeConfig(), axios: { get: sandbox.stub() }, getQuote })
      try {
        await uut.priceRequestBytes(1000000)
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.message, 'pin-service down')
      }
    })
  })
})
