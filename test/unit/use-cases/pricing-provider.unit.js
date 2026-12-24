/* eslint-env mocha */
import { assert } from 'chai'
import sinon from 'sinon'

import { PricingProvider, parseSpotRateUsdPerBch } from '../../../src/use-cases/pricing-provider.js'
import { computeRequiredUsdcAtomic } from '../../../src/lib/x402/quote.js'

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
      assert.isTrue(axios.get.calledOnceWith('https://pin.example.com/ipfs/payment-address', { timeout: 20000 }))
    })

    it('passes the configured pinServiceQuoteTimeoutMs to axios.get', async () => {
      const axios = { get: sandbox.stub().resolves({ data: { address: PAYOUT_ADDRESS, satsPerMb: 5700 } }) }
      const config = makeConfig()
      config.pinServiceQuoteTimeoutMs = 2500
      const uut = new PricingProvider({ config, axios })

      await uut.getSatsPerMb()

      assert.isTrue(axios.get.calledOnceWith('https://pin.example.com/ipfs/payment-address', { timeout: 2500 }))
    })

    it('propagates the URL and timeout message when the pin-service quote times out', async () => {
      const timeoutErr = new Error('timeout of 20000ms exceeded')
      timeoutErr.code = 'ECONNABORTED'
      const axios = { get: sandbox.stub().rejects(timeoutErr) }
      const uut = new PricingProvider({ config: makeConfig(), axios })

      try {
        await uut.getSatsPerMb()
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Failed to get a pin price from https://pin.example.com/ipfs/payment-address')
        assert.include(err.message, 'timeout')
        assert.isTrue(axios.get.calledOnceWith('https://pin.example.com/ipfs/payment-address', { timeout: 20000 }))
      }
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

    it('passes the configured spotRateTimeoutMs to axios.get', async () => {
      const axios = { get: sandbox.stub().resolves({ data: { amount: '512.34' } }) }
      const uut = new PricingProvider({
        config: makeConfig({ spotRateTimeoutMs: 2500 }),
        axios
      })

      await uut.getSpotRateUsdPerBch()

      assert.isTrue(axios.get.calledOnceWith('https://price-api.example.com/BCH-USD', { timeout: 2500 }))
    })

    it('defaults the spot-rate timeout to 10000ms', async () => {
      const axios = { get: sandbox.stub().resolves({ data: { amount: '512.34' } }) }
      const uut = new PricingProvider({ config: makeConfig(), axios })

      await uut.getSpotRateUsdPerBch()

      assert.isTrue(axios.get.calledOnceWith('https://price-api.example.com/BCH-USD', { timeout: 10000 }))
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

      // 2,000 sats -> ~$0.010 (below PS010's 4,000-sat minimum payment) -> floored at $0.02
      const result = await uut.usdcForSats(2000)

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

      // 1,900 sats at 501 -> ~$0.0095 -> below min charge (below PS010's
      // 4,000-sat minimum payment; 2,000 sats would be ~$0.01002, just over
      // this test's $0.01 floor)
      const tiny = await uut.usdcForSats(1900)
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
      // USDC meter is $0.02/MB pro-rata, independent of the sats conversion.
      assert.equal(quote.usdcPerMb, 0.02)
      assert.equal(quote.usdcAtomic, '20000')
      assert.equal(quote.usdc, 0.02)
      assert.isFalse(quote.minChargeApplied)
      assert.isFalse(quote.dustFloorApplied)
    })

    it('pro-rates USDC by bytes with no whole-MB cliff and uses PS010 sats', async () => {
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

      // Legacy informational mbUnits stays ceil(1000001/1e6) = 2.
      assert.equal(quote.mbUnits, 2)
      // PS010 requiredSatsBCH is pro-rated: ceil(1000001 * 5700 / 1e6) = 5701.
      assert.equal(quote.meteredSats, 5701)
      assert.equal(quote.satsRequired, 5701)
      // 1.000001 MB * $0.02/MB = 20000.02 atomic -> ceil 20001 (not 40000).
      assert.equal(quote.usdcAtomic, '20001')
    })

    it('prices the USDC meter per byte schedule with a 0.01 USDC minimum', async () => {
      const getQuote = sandbox.stub().resolves({ address: PAYOUT_ADDRESS, satsPerMb: 5700 })
      const axios = { get: sandbox.stub().resolves({ data: { amount: '500' } }) }
      const uut = new PricingProvider({
        config: makeConfig({ spotBuffer: 1, minChargeUsdc: 0.01 }),
        axios,
        getQuote
      })

      const cases = [
        [44, '10000', true],
        [500000, '10000', false], // meter == min at exactly 0.5 MB (0.01 USDC)
        [400000, '10000', true], // ceil(400000/50)=8000 < 10000 -> minimum binds
        [500001, '10001', false],
        [1000000, '20000', false],
        [1000001, '20001', false],
        [1200000, '24000', false],
        [3300000, '66000', false],
        [5000000, '100000', false],
        [7000000, '140000', false],
        [10000000, '200000', false]
      ]
      for (const [bytes, expected, minApplied] of cases) {
        const quote = await uut.priceRequestBytes(bytes)
        assert.equal(quote.usdcAtomic, expected, `${bytes} bytes -> ${expected}`)
        assert.equal(quote.minChargeApplied, minApplied, `${bytes} bytes minChargeApplied`)
      }
    })

    it('PS010 cost-cover floor wins when it exceeds the $0.02/MB USDC meter', async () => {
      const getQuote = sandbox.stub().resolves({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })
      // 1 MB at 2,000 sats/MB -> the flat 4,000-sat minimum payment binds
      // (0.00004 BCH at $5000/BCH x1.1 = ~$0.22 = 220000 atomic).
      const axios = { get: sandbox.stub().resolves({ data: { amount: '5000' } }) }
      const uut = new PricingProvider({
        config: makeConfig({ spotBuffer: 1.1, minChargeUsdc: 0.01 }),
        axios,
        getQuote
      })

      const quote = await uut.priceRequestBytes(1000000)
      assert.equal(quote.usdcAtomic, '20000', 'USDC meter is $0.02/MB')

      const parity = await computeRequiredUsdcAtomic({
        pricingProvider: uut,
        fileSizeBytes: 1000000,
        sizeQuote: quote
      })
      assert.equal(parity.satsRequired, 4000)
      assert.equal(parity.satsCover.usdcAtomic, '220000')
      assert.equal(parity.requiredUsdcAtomic, '220000', 'cost cover must win')
    })

    it('floors the sats quote at the flat 4,000-sat minimum payment', async () => {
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
      assert.equal(quote.meteredSats, 1)
      assert.equal(quote.satsRequired, 4000)
      assert.isTrue(quote.minimumPaymentApplied)
      assert.isTrue(quote.dustFloorApplied, 'deprecated alias mirrors minimumPaymentApplied')
      // 10 bytes * $0.02/MB is below the $0.01 min charge -> floored in USDC
      assert.isTrue(quote.minChargeApplied)
      assert.equal(quote.usdcAtomic, '10000')
    })

    it('USDC meter ignores the spot buffer (which only affects the sats-cover floor)', async () => {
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

      // 1 MB * $0.02/MB = $0.02 (20000 atomic), independent of spot/buffer.
      assert.equal(quote.satsRequired, 4000)
      assert.equal(quote.usdcAtomic, '20000')
      // The sats conversion still applies the buffer and is below the meter here.
      const cover = await uut.usdcForSats(4000)
      assert.equal(cover.usdcAtomic, '25000')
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
      await uut.usdcForSats(2000)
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
      assert.equal(quote.usdcAtomic, '40000')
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
