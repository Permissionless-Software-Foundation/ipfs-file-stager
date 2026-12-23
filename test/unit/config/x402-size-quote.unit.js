/* eslint-env mocha */
import { assert } from 'chai'
import sinon from 'sinon'

import config from '../../../config/index.js'
import {
  buildDynamicPrice,
  buildX402Routes,
  extractCidFromContext
} from '../../../src/config/x402.js'
import { PricingProvider } from '../../../src/use-cases/pricing-provider.js'
import IpfsUseCases from '../../../src/use-cases/ipfs-use-cases.js'
import { createQuoteStore } from '../../../src/lib/x402/quote-store.js'
import { createCidSizeResolver } from '../../../src/lib/x402/cid-size-resolver.js'
import { createX402CidSizeGuardMiddleware } from '../../../src/middleware/x402-cid-size-guard.js'
import adapters from '../mocks/adapters/index.js'
import PSFFPPMock from '../mocks/psffpp-mock.js'

const GOOD = '0x' + 'a'.repeat(40)
const PAYER = '0x' + 'b'.repeat(40)
const PAYOUT_ADDRESS = 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr'
const CID = 'bafybeiajaoslkqayf4neju6tjywgmnsobdho5kfoerh6e3ry2jj46x64ce'
const BIG_FILE_BYTES = 10485760 // the real 10 MB file from the live report

function makeContext (body, query) {
  return {
    adapter: {
      getBody: () => body,
      getQueryParams: () => query || {}
    }
  }
}

function makePricingConfig (overrides = {}) {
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

function makePricingProvider (opts = {}) {
  const satsPerMb = opts.satsPerMb ?? 2000
  const usdPerBch = opts.usdPerBch ?? 500
  const axios = { get: async () => ({ data: { usd: usdPerBch } }) }
  const getQuote = async () => ({ address: PAYOUT_ADDRESS, satsPerMb })
  return new PricingProvider({
    config: makePricingConfig(opts.x402),
    axios,
    getQuote
  })
}

describe('#x402 402 quote prices from the CID real size', () => {
  let origX402
  let sandbox

  beforeEach(() => {
    sandbox = sinon.createSandbox()
    origX402 = { ...config.x402 }
    config.x402 = {
      ...origX402,
      network: 'eip155:8453',
      usdcPayToAddress: GOOD,
      usdcAssetAddress: '',
      minChargeUsdc: 0.01,
      spotBuffer: 1.1,
      bazaarEnabled: false,
      routePattern: ''
    }
  })

  afterEach(() => {
    sandbox.restore()
    config.x402 = origX402
  })

  it('extractCidFromContext reads cid from body or query and ignores junk', () => {
    assert.equal(extractCidFromContext(makeContext({ cid: CID })), CID)
    assert.equal(extractCidFromContext(makeContext({}, { cid: ` ${CID} ` })), CID)
    assert.isNull(extractCidFromContext(makeContext({ cid: '' })))
    assert.isNull(extractCidFromContext(makeContext({ cid: 42 })))
    assert.isNull(extractCidFromContext({}))
  })

  it('prices from the real CID size when only a cid is supplied (no declared size)', async () => {
    // Council-rate equivalent of the live report: 705 sats/MB at $500/BCH x1.1.
    const pricingProvider = makePricingProvider({ satsPerMb: 705, usdPerBch: 500 })
    const expected = await pricingProvider.priceRequestBytes(BIG_FILE_BYTES)
    const stat = sandbox.stub().resolves({ cid: CID, fileSize: BIG_FILE_BYTES })

    const priceFn = buildDynamicPrice({
      pricingProvider,
      network: 'eip155:8453',
      stat,
      warn: () => {}
    })

    const quote = await priceFn(makeContext({ cid: CID, filename: 'big.bin' }))

    assert.isTrue(stat.calledOnceWithExactly({ cid: CID }))
    // 10485760 bytes * $0.02/MB pro-rata = 209715.2 atomic -> ceil 209716.
    // (PS010 sats cover: 7393 sats at $500/BCH x1.1 = 40662 atomic, below meter.)
    assert.equal(expected.usdcAtomic, '209716')
    assert.equal(quote.amount, expected.usdcAtomic)
    assert.notEqual(quote.amount, '10000', 'must not quote the floor for a real 10 MB file')
  })

  it('prices a big CID through the real useCases.stat() (CID object reaches fs.stat)', async () => {
    // Regression: the middleware's stat-by-CID path called
    // IpfsUseCases.stat() with a string CID, and @helia/unixfs stat() threw
    // "Cannot read properties of undefined (reading 'code')" for multi-block
    // files. Verify the middleware path now hands fs.stat() a CID object.
    const pricingProvider = makePricingProvider({ satsPerMb: 705, usdPerBch: 500 })
    const expected = await pricingProvider.priceRequestBytes(BIG_FILE_BYTES)

    const ipfsUseCases = new IpfsUseCases({ adapters })
    ipfsUseCases.PSFFPP = PSFFPPMock.PSFFPPMock
    ipfsUseCases.requiredSatsBCH = PSFFPPMock.requiredSatsBCH
    const fsStat = sandbox.stub(adapters.ipfs.ipfs.fs, 'stat').resolves({
      cid: CID,
      fileSize: BIG_FILE_BYTES
    })

    const priceFn = buildDynamicPrice({
      pricingProvider,
      network: 'eip155:8453',
      getUseCases: () => ({ ipfs: ipfsUseCases }),
      warn: () => {}
    })

    const quote = await priceFn(makeContext({ cid: CID, filename: 'big.bin' }))

    assert.isTrue(fsStat.calledOnce)
    const passed = fsStat.firstCall.args[0]
    assert.isNotString(passed, 'fs.stat() must receive a CID object, not a string')
    assert.property(passed, 'multihash')
    assert.equal(passed.toString(), CID)
    assert.equal(quote.amount, expected.usdcAtomic)
  })

  it('uses the getUseCases() accessor lazily to reach ipfs.stat()', async () => {
    const pricingProvider = makePricingProvider({ satsPerMb: 705, usdPerBch: 500 })
    const expected = await pricingProvider.priceRequestBytes(BIG_FILE_BYTES)
    const stat = sandbox.stub().resolves({ cid: CID, fileSize: BIG_FILE_BYTES })
    let initialized = false

    const routes = buildX402Routes('/ipfs', {
      pricingProvider,
      stat: undefined,
      getUseCases: () => {
        if (!initialized) throw new Error('use-cases not initialized yet')
        return { ipfs: { stat } }
      },
      warn: () => {}
    })
    const route = routes[Object.keys(routes)[0]]

    initialized = true
    const quote = await route.accepts[0].price(makeContext({ cid: CID }))

    assert.isTrue(stat.calledOnceWithExactly({ cid: CID }))
    assert.equal(quote.amount, expected.usdcAtomic)
  })

  it('keeps using a declared sizeInMb as an optimisation (no stat call)', async () => {
    // $200/BCH keeps the PS010 4,000-sat minimum cover (~$0.0088 at x1.1) below
    // both the $0.01 min charge and the $0.02/MB meter at 1 MB.
    const pricingProvider = makePricingProvider({ satsPerMb: 2000, usdPerBch: 200 })
    const expected = await pricingProvider.priceRequestBytes(1000000)
    const stat = sandbox.stub().resolves({ cid: CID, fileSize: BIG_FILE_BYTES })

    const priceFn = buildDynamicPrice({
      pricingProvider,
      network: 'eip155:8453',
      stat,
      warn: () => {}
    })

    const quote = await priceFn(makeContext({ cid: CID, sizeInMb: 1 }))

    assert.isFalse(stat.called, 'declared size must win without a stat lookup')
    assert.equal(quote.amount, expected.usdcAtomic)
    // 1 MB at $0.02/MB = 20000 atomic (PS010 cover is ~8800 atomic).
    assert.equal(quote.amount, '20000')
  })

  it('falls back to the floor quote when stat() fails, without throwing', async () => {
    const pricingProvider = makePricingProvider({ satsPerMb: 705, usdPerBch: 500 })
    const stat = sandbox.stub().rejects(new Error('not found'))
    const warnings = []

    const priceFn = buildDynamicPrice({
      pricingProvider,
      network: 'eip155:8453',
      stat,
      warn: (msg) => warnings.push(msg)
    })

    const quote = await priceFn(makeContext({ cid: CID }))

    assert.equal(quote.amount, '10000')
    assert.isTrue(stat.calledOnce)
    assert.isTrue(warnings.some(w => w.includes(CID)), 'should log a warning naming the CID')
  })

  it('falls back to the floor quote when there is no cid, without throwing', async () => {
    const pricingProvider = makePricingProvider({ satsPerMb: 705, usdPerBch: 500 })
    const stat = sandbox.stub().resolves({ fileSize: BIG_FILE_BYTES })
    const warnings = []

    const priceFn = buildDynamicPrice({
      pricingProvider,
      network: 'eip155:8453',
      stat,
      warn: (msg) => warnings.push(msg)
    })

    const quote = await priceFn(makeContext({ filename: 'no-cid.bin' }))

    assert.equal(quote.amount, '10000')
    assert.isFalse(stat.called)
    assert.isAtLeast(warnings.length, 1)
  })

  it('falls back to the floor quote when the stat lookup times out', async () => {
    const pricingProvider = makePricingProvider({ satsPerMb: 705, usdPerBch: 500 })
    const stat = () => new Promise(() => {})
    const warnings = []

    const priceFn = buildDynamicPrice({
      pricingProvider,
      network: 'eip155:8453',
      stat,
      statTimeoutMs: 20,
      warn: (msg) => warnings.push(msg)
    })

    const quote = await priceFn(makeContext({ cid: CID }))

    assert.equal(quote.amount, '10000')
    assert.isTrue(warnings.some(w => w.includes('timed out')))
  })

  it('caches the CID size so repeated 402s/retries stat only once', async () => {
    const pricingProvider = makePricingProvider({ satsPerMb: 705, usdPerBch: 500 })
    const stat = sandbox.stub().resolves({ cid: CID, fileSize: BIG_FILE_BYTES })

    const priceFn = buildDynamicPrice({
      pricingProvider,
      network: 'eip155:8453',
      stat,
      warn: () => {}
    })

    const first = await priceFn(makeContext({ cid: CID }))
    const second = await priceFn(makeContext({ cid: CID }))

    assert.equal(first.amount, second.amount)
    assert.isTrue(stat.calledOnce, 'stat() should be cached per CID')
  })

  it('reuses a shared CID size resolver so a pre-check stat is not repeated by the 402 quote', async () => {
    const pricingProvider = makePricingProvider({ satsPerMb: 705, usdPerBch: 500 })
    const expected = await pricingProvider.priceRequestBytes(BIG_FILE_BYTES)
    const stat = sandbox.stub().resolves({ cid: CID, fileSize: BIG_FILE_BYTES })
    const { createCidSizeResolver } = await import('../../../src/lib/x402/cid-size-resolver.js')
    const sizeResolver = createCidSizeResolver({ stat })

    // Pre-check resolves + caches the size before the 402 gate runs.
    assert.equal(await sizeResolver.resolveSizeBytes(CID), BIG_FILE_BYTES)

    const priceFn = buildDynamicPrice({
      pricingProvider,
      network: 'eip155:8453',
      sizeResolver,
      warn: () => {}
    })
    const quote = await priceFn(makeContext({ cid: CID, filename: 'big.bin' }))

    assert.equal(quote.amount, expected.usdcAtomic)
    assert.isTrue(stat.calledOnce, 'the shared resolver must reuse the pre-check stat')
  })

  it('parity: the 402 amount for the 10 MB CID is accepted by generatePinClaim()', async () => {
    adapters.localdb.X402Settlement._reset()
    const middlewareProvider = makePricingProvider({ satsPerMb: 705, usdPerBch: 500 })
    const priceFn = buildDynamicPrice({
      pricingProvider: middlewareProvider,
      network: 'eip155:8453',
      stat: sandbox.stub().resolves({ cid: CID, fileSize: BIG_FILE_BYTES }),
      warn: () => {}
    })

    const quote = await priceFn(makeContext({ cid: CID, filename: 'big.bin' }))

    const uut = new IpfsUseCases({ adapters })
    uut.PSFFPP = PSFFPPMock.PSFFPPMock
    uut.requiredSatsBCH = PSFFPPMock.requiredSatsBCH
    uut.config.pinServiceUrl = 'https://pin.example.com'
    uut.pricingProvider = makePricingProvider({ satsPerMb: 705, usdPerBch: 500 })
    sandbox.stub(uut, 'stat').resolves({ cid: CID, fileSize: BIG_FILE_BYTES })
    sandbox.stub(uut, '_fetchFundingUtxos').resolves([
      { tx_hash: 'cd'.repeat(32), tx_pos: 0, value: 50000, height: 800000 }
    ])
    sandbox.stub(uut, '_getPinServiceQuote').resolves({
      address: PAYOUT_ADDRESS,
      satsPerMb: 705
    })
    sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves('aa'.repeat(32))
    sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([
      {
        txid: 'aa'.repeat(32),
        vout: [{ value: 30000, scriptPubKey: { addresses: [PAYOUT_ADDRESS] } }]
      }
    ])

    const result = await uut.generatePinClaim({
      cid: CID,
      filename: 'big.bin',
      x402Payment: {
        x402Version: 2,
        scheme: 'exact',
        network: 'eip155:8453',
        amountAtomic: quote.amount,
        from: PAYER,
        to: GOOD,
        nonce: '0x' + '1'.repeat(64)
      }
    })

    assert.isTrue(result.success, 'the 402 quote must not be rejected as underpaying')
    assert.equal(result.x402.amountAtomic, quote.amount)
    assert.equal(result.x402.requiredUsdc, Number(quote.amount) / 1e6)
  })

  it('records the amount actually returned in the 402 quote for the CID', async () => {
    const pricingProvider = makePricingProvider({ satsPerMb: 705, usdPerBch: 500 })
    const expected = await pricingProvider.priceRequestBytes(BIG_FILE_BYTES)
    const quoteStore = createQuoteStore()
    const priceFn = buildDynamicPrice({
      pricingProvider,
      network: 'eip155:8453',
      stat: sandbox.stub().resolves({ cid: CID, fileSize: BIG_FILE_BYTES }),
      quoteStore,
      warn: () => {}
    })

    const quote = await priceFn(makeContext({ cid: CID, filename: 'big.bin' }))

    assert.equal(quote.amount, expected.usdcAtomic)
    const recorded = quoteStore.lookup(CID)
    assert.isObject(recorded)
    assert.equal(recorded.amountAtomic, quote.amount, 'store must record the returned quote amount')
    assert.isNull(quoteStore.lookup('bafybeiajaoslkqayf4neju6tjywgmnsobdho5kfoerh6e3ry2jj46x64cf'),
      'must not record a quote for a different CID')
  })

  it('shared PricingProvider: 402 quote and handler read the same cached spot rate', async () => {
    adapters.localdb.X402Settlement._reset()
    let spotCalls = 0
    const axios = {
      get: async () => {
        spotCalls++
        // Every uncached fetch returns a different spot rate (simulates a tick).
        // $200/BCH keeps the PS010 4,000-sat minimum cover (~$0.0088) below the
        // $0.01 min charge, so the $0.02/MB meter wins at 1 MB.
        return { data: { usd: 200 + (spotCalls - 1) } }
      }
    }
    const sharedProvider = new PricingProvider({
      config: makePricingConfig(),
      axios,
      getQuote: async () => ({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })
    })
    const quoteStore = createQuoteStore()

    const priceFn = buildDynamicPrice({
      pricingProvider: sharedProvider,
      network: 'eip155:8453',
      stat: sandbox.stub().resolves({ cid: CID, fileSize: 1000000 }),
      quoteStore,
      warn: () => {}
    })
    const quote = await priceFn(makeContext({ cid: CID, filename: 'one.bin' }))
    // 1 MB at $0.02/MB = 20000 atomic (PS010 sats cover ~8800 atomic).
    assert.equal(quote.amount, '20000')

    const uut = new IpfsUseCases({ adapters, pricingProvider: sharedProvider, quoteStore })
    uut.PSFFPP = PSFFPPMock.PSFFPPMock
    uut.requiredSatsBCH = PSFFPPMock.requiredSatsBCH
    const origPinServiceUrl = uut.config.pinServiceUrl
    uut.config.pinServiceUrl = 'https://pin.example.com'
    try {
      sandbox.stub(uut, 'stat').resolves({ cid: CID, fileSize: 1000000 })
      sandbox.stub(uut, '_fetchFundingUtxos').resolves([
        { tx_hash: 'cd'.repeat(32), tx_pos: 0, value: 50000, height: 800000 }
      ])
      sandbox.stub(uut, '_getPinServiceQuote').resolves({
        address: PAYOUT_ADDRESS,
        satsPerMb: 2000
      })
      sandbox.stub(uut, '_getPinRecord').resolves(null)
      sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves('aa'.repeat(32))
      sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([
        { txid: 'aa'.repeat(32), vout: [{ value: 2000, scriptPubKey: { addresses: [PAYOUT_ADDRESS] } }] }
      ])

      const result = await uut.generatePinClaim({
        cid: CID,
        filename: 'one.bin',
        x402Payment: {
          x402Version: 2,
          scheme: 'exact',
          network: 'eip155:8453',
          amountAtomic: quote.amount,
          from: PAYER,
          to: GOOD,
          nonce: '0x' + '1'.repeat(64)
        }
      })

      assert.isTrue(result.success)
      assert.equal(result.x402.requiredUsdc, 0.02)
      assert.equal(spotCalls, 1, 'the spot rate must be fetched once and shared via the cache')
    } finally {
      uut.config.pinServiceUrl = origPinServiceUrl
    }
  })

  it('size resolver uses the size recorded at upload for a big CID (no stat, no 409, metered quote)', async () => {
    const pricingProvider = makePricingProvider({ satsPerMb: 705, usdPerBch: 500 })
    const expected = await pricingProvider.priceRequestBytes(BIG_FILE_BYTES)
    const ipfsUseCases = new IpfsUseCases({ adapters })
    ipfsUseCases.PSFFPP = PSFFPPMock.PSFFPPMock
    ipfsUseCases.requiredSatsBCH = PSFFPPMock.requiredSatsBCH

    sandbox.stub(ipfsUseCases.fs, 'createReadStream').returns('content')
    sandbox.stub(adapters.ipfs.ipfs.fs, 'addFile').resolves(CID)
    await ipfsUseCases.upload({
      file: { originalFilename: 'big.bin', size: BIG_FILE_BYTES, filepath: 'big.bin' }
    })

    // The staged block is gone hours later: IPFS stat() hangs/fails.
    const fsStat = sandbox.stub(adapters.ipfs.ipfs.fs, 'stat').rejects(new Error('block unreachable'))

    const resolver = createCidSizeResolver({ getUseCases: () => ({ ipfs: ipfsUseCases }) })
    assert.equal(await resolver.resolveSizeBytes(CID), BIG_FILE_BYTES)

    // The pre-payment size guard lets the request through (no 409).
    const guard = createX402CidSizeGuardMiddleware({
      config: { apiPrefix: '/ipfs' },
      resolveSizeBytes: resolver.resolveSizeBytes,
      warn: () => {}
    })
    const ctx = {
      method: 'POST',
      path: '/ipfs/generatePinClaim',
      request: { body: { cid: CID, filename: 'big.bin' } }
    }
    let nextCalled = false
    await guard(ctx, async () => { nextCalled = true })
    assert.isTrue(nextCalled, 'recorded upload size must not produce a 409')
    assert.isUndefined(ctx.status)

    // The 402 quote stays metered for the 10 MB CID.
    const priceFn = buildDynamicPrice({
      pricingProvider,
      network: 'eip155:8453',
      getUseCases: () => ({ ipfs: ipfsUseCases }),
      quoteStore: createQuoteStore(),
      warn: () => {}
    })
    const quote = await priceFn(makeContext({ cid: CID, filename: 'big.bin' }))

    assert.equal(quote.amount, expected.usdcAtomic)
    assert.notEqual(quote.amount, '10000', 'must quote the metered price, not the floor')
    assert.isFalse(fsStat.called, 'IPFS stat() must not be called for an uploaded CID')
  })

  it('parity: manifest/well-known pricing is unaffected (no cid, static dynamic flag)', async () => {
    const { getX402WellKnownManifest } = await import('../../../src/config/x402.js')
    const manifest = getX402WellKnownManifest('/ipfs')
    const accepts = manifest.resources[0].accepts[0]
    assert.isTrue(accepts.price.dynamic)
    assert.equal(accepts.price.minimum, config.x402.minChargeUsdc)
  })
})
