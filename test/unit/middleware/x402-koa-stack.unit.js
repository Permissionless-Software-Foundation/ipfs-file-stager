/* eslint-env mocha */
import { assert } from 'chai'
import { applyX402KoaStack } from '../../../src/middleware/x402-koa-stack.js'
import config from '../../../config/index.js'

const GOOD = '0x' + 'c'.repeat(40)

// Offline facilitator client: initialize() fetches supported kinds, so the unit
// test must not touch the network.
function makeFakeFacilitatorClient () {
  return {
    async getSupported () {
      return {
        kinds: [{ x402Version: 2, network: 'eip155:8453', scheme: 'exact' }],
        extensions: [],
        signers: {}
      }
    },
    async verify () {
      return { isValid: true }
    },
    async settle () {
      return { success: true, transaction: '0xfake' }
    }
  }
}

const fakePricingProvider = {
  async priceRequestBytes () {
    return { usdcAtomic: '10000', usdc: 0.01, asset: '0x' + 'a'.repeat(40) }
  }
}

describe('#applyX402KoaStack', () => {
  let prevSvcEnv
  let origX402
  let origApiPrefix

  beforeEach(() => {
    prevSvcEnv = process.env.SVC_ENV
    process.env.SVC_ENV = 'development'
    origX402 = { ...config.x402 }
    origApiPrefix = config.apiPrefix
    config.x402 = {
      ...origX402,
      enabled: true,
      network: 'eip155:8453',
      usdcPayToAddress: GOOD,
      minChargeUsdc: 0.01,
      bazaarEnabled: false,
      facilitatorUrl: 'https://x402.dexter.cash',
      routePattern: ''
    }
    config.apiPrefix = '/ipfs'
  })

  afterEach(() => {
    if (prevSvcEnv === undefined) delete process.env.SVC_ENV
    else process.env.SVC_ENV = prevSvcEnv
    config.x402 = origX402
    config.apiPrefix = origApiPrefix
  })

  it('registers middleware when x402 enabled and not test', async () => {
    const useCalls = []
    const app = {
      use: (fn) => {
        useCalls.push(fn)
      }
    }
    applyX402KoaStack(app, {
      config: { ...config, env: 'development' },
      facilitatorClient: makeFakeFacilitatorClient(),
      pricingProvider: fakePricingProvider
    })
    assert.equal(useCalls.length, 4, 'should register pin-dedupe + size-guard pre-checks + bridge + koaConnect middleware')
    // Let the eager facilitator initialize() settle before the test ends.
    await new Promise(resolve => setTimeout(resolve, 10))
  })

  it('mounts the pin-dedupe pre-check before the x402 payment middleware', async () => {
    const useCalls = []
    const app = { use: (fn) => useCalls.push(fn) }
    const pinned = {
      alreadyPinned: true,
      cid: 'bafy',
      claimTxid: 'cc'.repeat(32),
      proofOfBurnTxid: 'bb'.repeat(32),
      dataPinned: true
    }
    applyX402KoaStack(app, {
      config: { ...config, env: 'development' },
      facilitatorClient: makeFakeFacilitatorClient(),
      pricingProvider: fakePricingProvider,
      getUseCases: () => ({
        ipfs: { checkAlreadyPinned: async () => pinned }
      })
    })

    assert.lengthOf(useCalls, 4)
    const ctx = {
      method: 'POST',
      path: '/ipfs/generatePinClaim',
      request: { body: { cid: 'bafy', filename: 'f.txt' } }
    }
    let nextCalled = false
    await useCalls[0](ctx, async () => { nextCalled = true })

    assert.isFalse(nextCalled, 'already-pinned CID must not reach the 402 middleware')
    assert.equal(ctx.status, 200)
    assert.deepEqual(ctx.body, pinned)
    // Let the eager facilitator initialize() settle before the test ends.
    await new Promise(resolve => setTimeout(resolve, 10))
  })

  it('mounts the CID size guard before the x402 payment middleware and rejects unstattable CIDs with 409', async () => {
    const useCalls = []
    const app = { use: (fn) => useCalls.push(fn) }
    applyX402KoaStack(app, {
      config: { ...config, env: 'development' },
      facilitatorClient: makeFakeFacilitatorClient(),
      pricingProvider: fakePricingProvider,
      getUseCases: () => ({
        ipfs: {
          checkAlreadyPinned: async () => null,
          stat: async () => { throw new Error('ipfs timeout') }
        }
      })
    })

    assert.lengthOf(useCalls, 4)
    const ctx = {
      method: 'POST',
      path: '/ipfs/generatePinClaim',
      request: { body: { cid: 'bafy', filename: 'f.txt' } }
    }
    let nextCalled = false
    await useCalls[1](ctx, async () => { nextCalled = true })

    assert.isFalse(nextCalled, 'unstattable CID must not reach the 402 middleware')
    assert.equal(ctx.status, 409)
    assert.isFalse(ctx.body.success)
    assert.equal(ctx.body.status, 409)
    assert.include(ctx.body.message, 'bafy')
    // Let the eager facilitator initialize() settle before the test ends.
    await new Promise(resolve => setTimeout(resolve, 10))
  })

  it('no-op when env is test', () => {
    const useCalls = []
    const app = { use: (fn) => useCalls.push(fn) }
    applyX402KoaStack(app, { config: { ...config, env: 'test' } })
    assert.lengthOf(useCalls, 0)
  })

  it('no x402 middleware when X402 disabled (only info path)', () => {
    const useCalls = []
    const app = { use: (fn) => useCalls.push(fn) }
    config.x402 = { ...config.x402, enabled: false }
    applyX402KoaStack(app, { config: { ...config, env: 'development' } })
    assert.lengthOf(useCalls, 0)
  })
})
