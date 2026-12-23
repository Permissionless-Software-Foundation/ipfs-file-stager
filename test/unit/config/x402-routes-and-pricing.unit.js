/* eslint-env mocha */
import { assert } from 'chai'
import config from '../../../config/index.js'
import {
  buildX402Routes,
  buildDynamicPrice,
  buildDynamicPayTo,
  extractSizeInMbFromContext,
  resolveProtectedRoute,
  getX402WellKnownManifest,
  getX402AgentAuthPricing,
  createAuthHeader,
  getFacilitatorHttpUrl,
  resolvePrimaryFacilitatorKey,
  getActiveFacilitatorKeys,
  getFacilitatorConnectionOptions,
  getFacilitatorConfig,
  facilitatorRequiresAuth,
  assertEvmPayTo,
  resolveUsdcEip712Extra
} from '../../../src/config/x402.js'

const GOOD = '0x' + 'a'.repeat(40)
const GOOD_ALT = '0x' + 'b'.repeat(40)

function makeContext (body, query) {
  return {
    adapter: {
      getBody: () => body,
      getQueryParams: () => query || {}
    }
  }
}

describe('#x402 buildX402Routes / manifest / getX402AgentAuthPricing / createAuthHeader', () => {
  let origX402
  let origApiPrefix
  let origConsoleLog
  let savedPrimary, savedActive, savedPayai, savedRoute

  beforeEach(() => {
    origX402 = { ...config.x402 }
    origApiPrefix = config.apiPrefix
    origConsoleLog = console.log
    savedPrimary = process.env.PRIMARY_FACILITATOR
    savedActive = process.env.ACTIVE_FACILITATORS
    savedPayai = process.env.PAYAI_FACILITATOR_URL
    savedRoute = process.env.X402_ROUTE_PATTERN
    console.log = () => {}
  })

  afterEach(() => {
    config.x402 = origX402
    config.apiPrefix = origApiPrefix
    console.log = origConsoleLog
    if (savedPrimary === undefined) delete process.env.PRIMARY_FACILITATOR
    else process.env.PRIMARY_FACILITATOR = savedPrimary
    if (savedActive === undefined) delete process.env.ACTIVE_FACILITATORS
    else process.env.ACTIVE_FACILITATORS = savedActive
    if (savedPayai === undefined) delete process.env.PAYAI_FACILITATOR_URL
    else process.env.PAYAI_FACILITATOR_URL = savedPayai
    if (savedRoute === undefined) delete process.env.X402_ROUTE_PATTERN
    else process.env.X402_ROUTE_PATTERN = savedRoute
  })

  it('buildX402Routes returns a route with dynamic price and payTo functions', () => {
    config.x402 = {
      ...origX402,
      network: 'eip155:8453',
      usdcPayToAddress: GOOD,
      minChargeUsdc: 0.01,
      bazaarEnabled: false,
      routePattern: ''
    }
    config.apiPrefix = '/ipfs'
    const routes = buildX402Routes('/ipfs', { pricingProvider: {} })
    const key = Object.keys(routes)[0]
    const entry = routes[key]
    assert.equal(key, 'POST /ipfs/generatePinClaim')
    assert.isArray(entry.accepts)
    assert.equal(entry.accepts[0].scheme, 'exact')
    assert.equal(entry.accepts[0].maxTimeoutSeconds, 600)
    assert.isFunction(entry.accepts[0].price, 'price must be a DynamicPrice function')
    assert.isFunction(entry.accepts[0].payTo, 'payTo must be a DynamicPayTo function')
  })

  it('buildX402Routes honors X402_ROUTE_PATTERN via config', () => {
    config.x402 = {
      ...origX402,
      network: 'eip155:8453',
      usdcPayToAddress: GOOD,
      bazaarEnabled: false,
      routePattern: 'POST /ipfs/createPinClaim'
    }
    const routes = buildX402Routes('/ipfs', { pricingProvider: {} })
    assert.deepEqual(Object.keys(routes), ['POST /ipfs/createPinClaim'])
  })

  it('buildX402Routes with bazaarEnabled adds extensions', () => {
    config.x402 = {
      ...origX402,
      network: 'eip155:8453',
      usdcPayToAddress: GOOD,
      bazaarEnabled: true,
      routePattern: ''
    }
    const routes = buildX402Routes('/ipfs', { pricingProvider: {} })
    const entry = routes[Object.keys(routes)[0]]
    assert.isDefined(entry.extensions)
  })

  it('buildX402Routes throws when network missing', () => {
    config.x402 = { ...origX402, network: '', usdcPayToAddress: GOOD, bazaarEnabled: false }
    assert.throws(() => buildX402Routes('/ipfs'), /network is required/)
  })

  it('buildX402Routes throws when payTo missing', () => {
    config.x402 = { ...origX402, network: 'eip155:8453', usdcPayToAddress: '', bazaarEnabled: false }
    assert.throws(() => buildX402Routes('/ipfs'), /X402_USDC_PAYTO_ADDRESS/)
  })

  it('buildX402Routes throws on invalid EVM payTo', () => {
    config.x402 = {
      ...origX402,
      network: 'eip155:8453',
      usdcPayToAddress: 'not-an-address',
      bazaarEnabled: false
    }
    assert.throws(() => buildX402Routes('/ipfs'), /0x-prefixed/)
  })

  it('assertEvmPayTo only accepts 0x + 40 hex chars', () => {
    assert.doesNotThrow(() => assertEvmPayTo(GOOD))
    assert.throws(() => assertEvmPayTo('0x' + 'a'.repeat(39)), /0x-prefixed/)
    assert.throws(() => assertEvmPayTo('0x' + 'z'.repeat(40)), /0x-prefixed/)
  })

  it('dynamicPrice prices from the request body size via the pricing provider', async () => {
    let receivedBytes = null
    const pricingProvider = {
      async priceRequestBytes (bytes) {
        receivedBytes = bytes
        return { usdcAtomic: '15000', usdc: 0.015, asset: '0xfake' }
      }
    }
    config.x402 = {
      ...origX402,
      network: 'eip155:8453',
      usdcPayToAddress: GOOD,
      usdcAssetAddress: ''
    }

    const priceFn = buildDynamicPrice({ pricingProvider, network: 'eip155:8453' })
    const result = await priceFn(makeContext({ sizeInMb: 1.5 }))

    assert.equal(receivedBytes, 1500000)
    assert.equal(result.amount, '15000')
    assert.equal(result.asset, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')
  })

  it('dynamicPrice includes the EIP-712 domain in extra so EIP-3009 clients can sign', async () => {
    const pricingProvider = {
      async priceRequestBytes () {
        return { usdcAtomic: '15000', usdc: 0.015 }
      }
    }
    config.x402 = { ...origX402, network: 'eip155:8453', usdcAssetAddress: '' }
    const priceFn = buildDynamicPrice({ pricingProvider, network: 'eip155:8453' })
    const mainnet = await priceFn(makeContext({ sizeInMb: 1 }))
    assert.deepEqual(mainnet.extra, { name: 'USD Coin', version: '2' })

    config.x402 = { ...origX402, network: 'eip155:84532', usdcAssetAddress: '' }
    const sepFn = buildDynamicPrice({ pricingProvider, network: 'eip155:84532' })
    const sepolia = await sepFn(makeContext({ sizeInMb: 1 }))
    assert.deepEqual(sepolia.extra, { name: 'USDC', version: '2' })
  })

  it('resolveUsdcEip712Extra matches the asset contract, then the network, else {}', () => {
    assert.deepEqual(
      resolveUsdcEip712Extra('eip155:8453', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
      { name: 'USD Coin', version: '2' }
    )
    assert.deepEqual(
      resolveUsdcEip712Extra('eip155:8453', '0x036CbD53842c5426634e7929541eC2318f3dCF7e'),
      { name: 'USDC', version: '2' }
    )
    assert.deepEqual(resolveUsdcEip712Extra('eip155:84532', ''), { name: 'USDC', version: '2' })
    assert.deepEqual(resolveUsdcEip712Extra('eip155:99999', ''), {})
  })

  it('getX402WellKnownManifest carries the EIP-712 domain in accepts.extra', () => {
    config.x402 = {
      ...origX402,
      network: 'eip155:8453',
      usdcPayToAddress: GOOD_ALT,
      minChargeUsdc: 0.01,
      facilitatorUrl: 'https://facilitator.test/x402',
      usdcAssetAddress: ''
    }
    const accepts = getX402WellKnownManifest('/ipfs').resources[0].accepts[0]
    assert.deepEqual(accepts.extra, { name: 'USD Coin', version: '2' })
  })

  it('dynamicPrice accepts the fileSizeInMegabytes alias and a missing body (0 bytes)', async () => {
    const seen = []
    const pricingProvider = {
      async priceRequestBytes (bytes) {
        seen.push(bytes)
        return { usdcAtomic: '10000', usdc: 0.01 }
      }
    }
    config.x402 = { ...origX402, network: 'eip155:8453', usdcAssetAddress: '' }
    const priceFn = buildDynamicPrice({ pricingProvider, network: 'eip155:8453' })

    await priceFn(makeContext({ fileSizeInMegabytes: 2 }))
    await priceFn(makeContext(null))

    assert.deepEqual(seen, [2000000, 0])
  })

  it('extractSizeInMbFromContext reads the query string as a fallback', () => {
    const size = extractSizeInMbFromContext(makeContext({}, { sizeInMb: '3' }))
    assert.equal(size, 3)
  })

  it('extractSizeInMbFromContext returns 0 for garbage or missing values', () => {
    assert.equal(extractSizeInMbFromContext(makeContext({ sizeInMb: 'abc' })), 0)
    assert.equal(extractSizeInMbFromContext(makeContext({ sizeInMb: -1 })), 0)
    assert.equal(extractSizeInMbFromContext({}), 0)
  })

  it('dynamicPayTo returns the configured USDC collection address', () => {
    config.x402 = { ...origX402, usdcPayToAddress: GOOD_ALT }
    const payToFn = buildDynamicPayTo()
    assert.equal(payToFn(makeContext({})), GOOD_ALT)
  })

  it('dynamicPayTo fails closed when the payTo address is missing', () => {
    config.x402 = { ...origX402, usdcPayToAddress: '' }
    const payToFn = buildDynamicPayTo()
    assert.throws(() => payToFn(makeContext({})), /X402_USDC_PAYTO_ADDRESS/)
  })

  it('resolveProtectedRoute derives the route from the api prefix', () => {
    config.x402 = { ...origX402, routePattern: '' }
    assert.equal(resolveProtectedRoute('/ipfs'), 'POST /ipfs/generatePinClaim')
    assert.equal(resolveProtectedRoute('ipfs/'), 'POST /ipfs/generatePinClaim')
  })

  it('getX402WellKnownManifest returns v2 resource shape with dynamic pricing', () => {
    config.x402 = {
      ...origX402,
      network: 'eip155:8453',
      usdcPayToAddress: GOOD_ALT,
      minChargeUsdc: 0.01,
      facilitatorUrl: 'https://facilitator.test/x402'
    }
    const m = getX402WellKnownManifest('/ipfs')
    assert.equal(m.x402Version, 2)
    assert.equal(m.resources[0].resource, '/ipfs/*')
    const accepts = m.resources[0].accepts[0]
    assert.equal(accepts.payTo, GOOD_ALT)
    assert.isTrue(accepts.price.dynamic)
    assert.equal(accepts.price.minimum, 0.01)
    assert.equal(accepts.maxTimeoutSeconds, 600)
  })

  it('getX402AgentAuthPricing returns null when x402 disabled', () => {
    config.x402 = { ...origX402, enabled: false, usdcPayToAddress: GOOD, network: 'eip155:8453' }
    assert.isNull(getX402AgentAuthPricing())
  })

  it('getX402AgentAuthPricing returns null for invalid EVM address', () => {
    config.x402 = { ...origX402, enabled: true, usdcPayToAddress: 'nope', network: 'eip155:8453' }
    assert.isNull(getX402AgentAuthPricing())
  })

  it('getX402AgentAuthPricing returns object when valid', () => {
    config.x402 = {
      ...origX402,
      enabled: true,
      usdcPayToAddress: GOOD,
      network: 'eip155:8453',
      minChargeUsdc: 0.02,
      facilitatorUrl: 'https://f.test'
    }
    const p = getX402AgentAuthPricing()
    assert.isObject(p)
    assert.equal(p.payTo, GOOD)
  })

  it('createAuthHeader returns empty headers when CDP keys missing', async () => {
    config.x402 = {
      ...origX402,
      facilitatorKeyId: '',
      facilitatorSecretKey: ''
    }
    const h = await createAuthHeader()
    assert.deepEqual(h.verify, {})
    assert.deepEqual(h.settle, {})
    assert.deepEqual(h.supported, {})
  })

  it('getFacilitatorHttpUrl returns dexter, payai, and cdp default URLs', () => {
    process.env.PAYAI_FACILITATOR_URL = 'https://custom.payai.example/'
    assert.equal(getFacilitatorHttpUrl('dexter').includes('dexter.cash'), true)
    assert.equal(getFacilitatorHttpUrl('payai'), 'https://custom.payai.example')
    assert.equal(getFacilitatorHttpUrl('cdp').includes('cdp.coinbase.com'), true)
  })

  it('resolvePrimaryFacilitatorKey maps unknowns to cdp and honors env', () => {
    process.env.PRIMARY_FACILITATOR = 'nope'
    assert.equal(resolvePrimaryFacilitatorKey(), 'cdp')
    process.env.PRIMARY_FACILITATOR = 'dexter'
    assert.equal(resolvePrimaryFacilitatorKey(), 'dexter')
  })

  it('resolvePrimary uses default cdp when env empty and x402.primaryFacilitator is empty', () => {
    delete process.env.PRIMARY_FACILITATOR
    const prev = config.x402
    config.x402 = { ...origX402, primaryFacilitator: '' }
    assert.equal(resolvePrimaryFacilitatorKey(), 'cdp')
    config.x402 = prev
  })

  it('getActiveFacilitatorKeys falls back, filters, and reorders by primary', () => {
    delete process.env.ACTIVE_FACILITATORS
    const one = getActiveFacilitatorKeys()
    assert.isArray(one)
    process.env.ACTIVE_FACILITATORS = 'nope,cdp,cdp'
    assert.deepEqual(getActiveFacilitatorKeys(), ['cdp'])
    process.env.ACTIVE_FACILITATORS = 'cdp,dexter'
    const two = getActiveFacilitatorKeys()
    assert.deepEqual(two, ['cdp', 'dexter'])
    process.env.ACTIVE_FACILITATORS = 'nope,foo'
    const fallback = getActiveFacilitatorKeys()
    assert.deepEqual(fallback, [resolvePrimaryFacilitatorKey()])
  })

  it('getFacilitatorConnectionOptions uses per-facilitator URL when several active', () => {
    process.env.ACTIVE_FACILITATORS = 'cdp,dexter'
    const opts = getFacilitatorConnectionOptions()
    assert.isAtLeast(opts.length, 2)
    const dex = opts.find(o => o.key === 'dexter')
    assert.isDefined(dex)
    assert.equal(dex.url, 'https://x402.dexter.cash')
  })

  it('getFacilitatorConfig and facilitatorRequiresAuth return sensible defaults', () => {
    const c = getFacilitatorConfig('nope')
    assert.equal(c.name, 'Coinbase CDP')
    assert.equal(facilitatorRequiresAuth('cdp'), true)
    assert.equal(facilitatorRequiresAuth('dexter'), false)
    assert.equal(facilitatorRequiresAuth('not-a-facilitator'), false)
  })

  it('getX402WellKnownManifest throws when network missing', () => {
    config.x402 = { ...origX402, network: '', usdcPayToAddress: GOOD, facilitatorUrl: 'https://f' }
    assert.throws(() => getX402WellKnownManifest('/ipfs'), /network is required/)
  })

  it('getX402WellKnownManifest throws when payTo missing', () => {
    config.x402 = { ...origX402, network: 'eip155:8453', usdcPayToAddress: '' }
    assert.throws(() => getX402WellKnownManifest('/ipfs'), /X402_USDC_PAYTO_ADDRESS/)
  })

  it('createAuthHeader returns bearer headers using the injected JWT signer', async () => {
    const calls = []
    const fakeGenerateJwt = async (opts) => {
      calls.push(opts)
      return `signed-token-${calls.length}`
    }
    config.x402 = {
      ...origX402,
      facilitatorKeyId: 'key-id-test',
      facilitatorSecretKey: 'test-secret-not-real'
    }
    const h = await createAuthHeader({ generateJwt: fakeGenerateJwt })
    assert.equal(h.verify.Authorization, 'Bearer signed-token-1')
    assert.equal(h.settle.Authorization, 'Bearer signed-token-2')
    assert.equal(h.supported.Authorization, 'Bearer signed-token-3')
    assert.equal(calls.length, 3)
    assert.equal(calls[0].requestPath, '/platform/v2/x402/verify')
    assert.equal(calls[2].requestMethod, 'GET')
  })
})
