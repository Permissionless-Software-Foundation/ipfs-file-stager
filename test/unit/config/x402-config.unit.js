/* eslint-env mocha */
import { assert } from 'chai'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../..')

describe('#config/env/common x402 env parsing', () => {
  const keys = [
    'X402_ENABLED', 'X402_BAZAAR_ENABLED', 'X402_NETWORK', 'x402_FACILITATOR_URL',
    'PRIMARY_FACILITATOR', 'ACTIVE_FACILITATORS', 'PAYAI_FACILITATOR_URL',
    'X402_USDC_PAYTO_ADDRESS', 'X402_USDC_ASSET', 'X402_SPOT_RATE_URL',
    'X402_SPOT_BUFFER', 'X402_USDC_PER_MB', 'X402_MIN_CHARGE_USDC', 'X402_ROUTE_PATTERN',
    'X402_PRICING_CACHE_TTL', 'X402_SPOT_CACHE_TTL', 'API_PREFIX',
    'X402_CLAIM_FEE_RATE', 'X402_UTXO_CONSUMER_URLS', 'X402_BCH_API_URL',
    'X402_PENDING_CLAIM_DEDUPE_TTL_MS', 'X402_ASYNC_CLAIM',
    'X402_ASYNC_CLAIM_START_DELAY_MS'
  ]
  const saved = {}

  beforeEach(() => {
    for (const k of keys) saved[k] = process.env[k]
  })

  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  const load = async (bust) => {
    const mod = await import(`../../../config/env/common.js?x402test=${bust}`)
    return mod.default
  }

  it('normalizeBoolean handles true/false strings and empty', async () => {
    process.env.X402_ENABLED = 'true'
    process.env.X402_BAZAAR_ENABLED = 'false'
    const c = await load('bool-1')
    assert.equal(c.x402.enabled, true)
    assert.equal(c.x402.bazaarEnabled, false)
  })

  it('normalizeBoolean returns default for unrecognized strings', async () => {
    process.env.X402_ENABLED = 'maybe'
    const c = await load('bool-unk')
    assert.equal(c.x402.enabled, false)
  })

  it('toV2Caip2Network maps base, base-sepolia, and passthrough eip155', async () => {
    process.env.X402_NETWORK = 'base'
    const a = await load('net-base')
    assert.equal(a.x402.network, 'eip155:8453')
    process.env.X402_NETWORK = 'base-sepolia'
    const b = await load('net-sep')
    assert.equal(b.x402.network, 'eip155:84532')
    process.env.X402_NETWORK = 'eip155:999'
    const c = await load('net-custom')
    assert.equal(c.x402.network, 'eip155:999')
  })

  it('toV2Caip2Network returns raw string for non-eip155 networks', async () => {
    process.env.X402_NETWORK = 'custom-network-id'
    const c = await load('net-raw')
    assert.equal(c.x402.network, 'custom-network-id')
  })

  it('resolveX402FacilitatorUrl uses explicit x402_FACILITATOR_URL and dexter primary', async () => {
    process.env.x402_FACILITATOR_URL = 'https://explicit.example/x402/'
    process.env.PRIMARY_FACILITATOR = 'cdp'
    const c = await load('fac-explicit')
    assert.equal(c.x402.facilitatorUrl, 'https://explicit.example/x402')
    delete process.env.x402_FACILITATOR_URL
    process.env.PRIMARY_FACILITATOR = 'dexter'
    const d = await load('fac-dex')
    assert.equal(d.x402.facilitatorUrl, 'https://x402.dexter.cash')
  })

  it('payai primary uses PAYAI_FACILITATOR_URL when set', async () => {
    process.env.PRIMARY_FACILITATOR = 'payai'
    process.env.PAYAI_FACILITATOR_URL = 'https://pay.example/custom/'
    const c = await load('fac-pay')
    assert.equal(c.x402.facilitatorUrl, 'https://pay.example/custom')
    delete process.env.PAYAI_FACILITATOR_URL
    const d = await load('fac-pay-def')
    assert.equal(d.x402.facilitatorUrl.includes('payai'), true)
  })

  it('primaryFacilitator falls back to cdp for unknown key', async () => {
    process.env.PRIMARY_FACILITATOR = 'not-a-real-key'
    const c = await load('pri-1')
    assert.equal(c.x402.primaryFacilitator, 'cdp')
  })

  it('parses ACTIVE_FACILITATORS CSV, filters unknown keys', async () => {
    process.env.ACTIVE_FACILITATORS = 'Dexter, nope, payai ,dexter'
    const c = await load('active-1')
    assert.deepEqual(c.x402.activeFacilitators, ['dexter', 'payai', 'dexter'])
  })

  it('defaults ACTIVE_FACILITATORS to an empty list', async () => {
    delete process.env.ACTIVE_FACILITATORS
    const c = await load('active-empty')
    assert.deepEqual(c.x402.activeFacilitators, [])
  })

  it('reads the new pricing/payTo envs with sane defaults', async () => {
    delete process.env.X402_USDC_PAYTO_ADDRESS
    delete process.env.X402_SPOT_RATE_URL
    delete process.env.X402_SPOT_BUFFER
    delete process.env.X402_USDC_PER_MB
    delete process.env.X402_MIN_CHARGE_USDC
    delete process.env.X402_ROUTE_PATTERN
    delete process.env.API_PREFIX
    const defaults = await load('pricing-defaults')
    assert.equal(defaults.x402.usdcPayToAddress, '')
    assert.equal(
      defaults.x402.spotRateUrl,
      'https://bch.fullstack.cash/v6/price/bchusd'
    )
    assert.equal(defaults.x402.spotBuffer, 1.1)
    assert.equal(defaults.x402.usdcPerMb, 0.02)
    assert.equal(defaults.x402.minChargeUsdc, 0.01)
    assert.equal(defaults.x402.routePattern, '')
    assert.equal(defaults.apiPrefix, '/ipfs')

    process.env.X402_USDC_PAYTO_ADDRESS = ' 0x' + '1'.repeat(40) + ' '
    process.env.X402_SPOT_RATE_URL = 'https://price-api.example/spot'
    process.env.X402_SPOT_BUFFER = '1.25'
    process.env.X402_USDC_PER_MB = '0.03'
    process.env.X402_MIN_CHARGE_USDC = '0.05'
    process.env.X402_ROUTE_PATTERN = 'POST /ipfs/generatePinClaim'
    process.env.API_PREFIX = '/ipfs'
    const custom = await load('pricing-custom')
    assert.equal(custom.x402.usdcPayToAddress, '0x' + '1'.repeat(40))
    assert.equal(custom.x402.spotRateUrl, 'https://price-api.example/spot')
    assert.equal(custom.x402.spotBuffer, 1.25)
    assert.equal(custom.x402.usdcPerMb, 0.03)
    assert.equal(custom.x402.minChargeUsdc, 0.05)
    assert.equal(custom.x402.routePattern, 'POST /ipfs/generatePinClaim')
  })

  it('invalid numeric pricing envs fall back to defaults', async () => {
    process.env.X402_SPOT_BUFFER = 'NaN'
    process.env.X402_USDC_PER_MB = '-0.02'
    process.env.X402_MIN_CHARGE_USDC = '-1'
    process.env.X402_PRICING_CACHE_TTL = 'abc'
    const c = await load('pricing-bad')
    assert.equal(c.x402.spotBuffer, 1.1)
    assert.equal(c.x402.usdcPerMb, 0.02)
    assert.equal(c.x402.minChargeUsdc, 0.01)
    assert.equal(c.x402.pricingCacheTtlSeconds, 60)
  })

  it('reads X402_CLAIM_FEE_RATE with a 2 sat/B default', async () => {
    delete process.env.X402_CLAIM_FEE_RATE
    const defaults = await load('fee-default')
    assert.equal(defaults.x402.claimFeeRate, 2)

    process.env.X402_CLAIM_FEE_RATE = '3.5'
    const custom = await load('fee-custom')
    assert.equal(custom.x402.claimFeeRate, 3.5)

    process.env.X402_CLAIM_FEE_RATE = 'not-a-number'
    const bad = await load('fee-bad')
    assert.equal(bad.x402.claimFeeRate, 2)
  })

  it('reads X402_PENDING_CLAIM_DEDUPE_TTL_MS with a 2 hour default', async () => {
    delete process.env.X402_PENDING_CLAIM_DEDUPE_TTL_MS
    const defaults = await load('pending-ttl-default')
    assert.equal(defaults.x402.pendingClaimDedupeTtlMs, 2 * 60 * 60 * 1000)

    process.env.X402_PENDING_CLAIM_DEDUPE_TTL_MS = '600000'
    const custom = await load('pending-ttl-custom')
    assert.equal(custom.x402.pendingClaimDedupeTtlMs, 600000)

    process.env.X402_PENDING_CLAIM_DEDUPE_TTL_MS = 'not-a-number'
    const bad = await load('pending-ttl-bad')
    assert.equal(bad.x402.pendingClaimDedupeTtlMs, 2 * 60 * 60 * 1000)
  })

  it('reads X402_ASYNC_CLAIM (default true) and X402_ASYNC_CLAIM_START_DELAY_MS', async () => {
    delete process.env.X402_ASYNC_CLAIM
    delete process.env.X402_ASYNC_CLAIM_START_DELAY_MS
    const defaults = await load('async-default')
    assert.isTrue(defaults.x402.asyncClaimEnabled)
    assert.equal(defaults.x402.asyncClaimStartDelayMs, 1500)

    process.env.X402_ASYNC_CLAIM = 'true'
    process.env.X402_ASYNC_CLAIM_START_DELAY_MS = '250'
    const custom = await load('async-custom')
    assert.isTrue(custom.x402.asyncClaimEnabled)
    assert.equal(custom.x402.asyncClaimStartDelayMs, 250)

    process.env.X402_ASYNC_CLAIM = 'false'
    const falseEnv = await load('async-false')
    assert.isFalse(falseEnv.x402.asyncClaimEnabled)

    process.env.X402_ASYNC_CLAIM = 'off'
    process.env.X402_ASYNC_CLAIM_START_DELAY_MS = '0'
    const off = await load('async-off')
    assert.isFalse(off.x402.asyncClaimEnabled)
    assert.equal(off.x402.asyncClaimStartDelayMs, 0)
  })

  it('reads X402_USDC_PER_MB with a 0.02 default and override', async () => {
    delete process.env.X402_USDC_PER_MB
    const defaults = await load('usdc-per-mb-default')
    assert.equal(defaults.x402.usdcPerMb, 0.02)

    process.env.X402_USDC_PER_MB = '0.035'
    const custom = await load('usdc-per-mb-custom')
    assert.equal(custom.x402.usdcPerMb, 0.035)

    process.env.X402_USDC_PER_MB = 'not-a-number'
    const bad = await load('usdc-per-mb-bad')
    assert.equal(bad.x402.usdcPerMb, 0.02)
  })

  it('getX402Settings exposes usdcPerMb', async () => {
    const { getX402Settings } = await import('../../../src/config/x402.js')
    const configMod = (await import('../../../config/index.js')).default
    const origX402 = { ...configMod.x402 }
    try {
      configMod.x402 = { ...origX402, usdcPerMb: 0.025 }
      const settings = getX402Settings()
      assert.equal(settings.usdcPerMb, 0.025)
    } finally {
      configMod.x402 = origX402
    }
  })

  it('getX402Settings exposes asyncClaim and asyncClaimStartDelayMs', async () => {
    const { getX402Settings, isAsyncClaimEnabled } = await import('../../../src/config/x402.js')
    const configMod = (await import('../../../config/index.js')).default
    const origX402 = { ...configMod.x402 }
    const prevEnv = process.env.X402_ASYNC_CLAIM
    try {
      delete process.env.X402_ASYNC_CLAIM
      configMod.x402 = { ...origX402, asyncClaimEnabled: false, asyncClaimStartDelayMs: 1500 }
      let settings = getX402Settings()
      assert.isFalse(settings.asyncClaim)
      assert.equal(settings.asyncClaimStartDelayMs, 1500)
      assert.isFalse(isAsyncClaimEnabled(configMod))

      configMod.x402 = { ...origX402, asyncClaimEnabled: true, asyncClaimStartDelayMs: 500 }
      settings = getX402Settings()
      assert.isTrue(settings.asyncClaim)
      assert.equal(settings.asyncClaimStartDelayMs, 500)
      assert.isTrue(isAsyncClaimEnabled(configMod))

      // Env override wins over config.
      process.env.X402_ASYNC_CLAIM = 'false'
      assert.isFalse(isAsyncClaimEnabled(configMod))
    } finally {
      configMod.x402 = origX402
      if (prevEnv === undefined) delete process.env.X402_ASYNC_CLAIM
      else process.env.X402_ASYNC_CLAIM = prevEnv
    }
  })

  it('reads X402_UTXO_CONSUMER_URLS with consumer-api defaults and keeps fulcrum as last resort', async () => {
    delete process.env.X402_UTXO_CONSUMER_URLS
    delete process.env.X402_BCH_API_URL
    const defaults = await load('utxo-default')
    assert.deepEqual(defaults.x402.utxoConsumerUrls, [
      'https://free-bch.fullstack.cash/',
      'https://cashstack.tokentiger.com/'
    ])
    assert.equal(defaults.x402.bchApiUrl, 'https://bch.fullstack.cash/v6')

    process.env.X402_UTXO_CONSUMER_URLS = ' https://a.example/ , https://b.example/ '
    process.env.X402_BCH_API_URL = 'https://fulcrum.example/v6/'
    const custom = await load('utxo-custom')
    assert.deepEqual(custom.x402.utxoConsumerUrls, [
      'https://a.example',
      'https://b.example'
    ])
    assert.equal(custom.x402.bchApiUrl, 'https://fulcrum.example/v6')

    process.env.X402_UTXO_CONSUMER_URLS = ' , '
    const blank = await load('utxo-blank')
    assert.deepEqual(blank.x402.utxoConsumerUrls, [
      'https://free-bch.fullstack.cash/',
      'https://cashstack.tokentiger.com/'
    ])
  })
})

describe('#x402 security scrub (no key-shaped residue in x402 source files)', () => {
  const files = [
    'src/config/x402.js',
    'src/middleware/x402-koa-stack.js',
    'src/middleware/x402-req-bridge.js',
    'src/lib/x402/facilitator-client-factory.js',
    'src/lib/x402/round-robin-facilitator-client.js',
    'src/lib/x402/payment-header.js',
    'src/controllers/discovery/controller.js',
    'src/controllers/discovery/index.js',
    'src/use-cases/pricing-provider.js',
    'config/env/common.js',
    'example-run-dev.sh'
  ]

  // 0x-prefixed 64-hex private keys, 86+ char base64 blobs, quoted UUID key IDs.
  const patterns = [
    { name: '0x + 64 hex chars', re: /0x[0-9a-fA-F]{64}/ },
    { name: '86+ char base64 secret', re: /[A-Za-z0-9+/]{86,}={0,2}/ },
    { name: 'quoted UUID key ID', re: /['"][0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}['"]/ }
  ]

  for (const file of files) {
    it(`${file} has no key-shaped residue`, () => {
      const content = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
      for (const { name, re } of patterns) {
        const match = content.match(re)
        assert.isNull(match, `${file} matched ${name}: ${match && match[0].slice(0, 12)}...`)
      }
    })
  }

  it('example-run-dev.sh uses placeholders, not real CDP key values', () => {
    const content = fs.readFileSync(path.join(REPO_ROOT, 'example-run-dev.sh'), 'utf8')
    assert.include(content, 'FACILITATOR_KEY_ID=YOUR_CDP_KEY_ID_HERE')
    assert.include(content, 'FACILITATOR_SECRET_KEY=YOUR_CDP_SECRET_KEY_HERE')
  })
})
