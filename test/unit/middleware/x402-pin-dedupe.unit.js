/* eslint-env mocha */
import { assert } from 'chai'
import sinon from 'sinon'
import { createX402PinDedupeMiddleware } from '../../../src/middleware/x402-pin-dedupe.js'

const CID = 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m'

const PINNED = {
  alreadyPinned: true,
  cid: CID,
  claimTxid: 'cc'.repeat(32),
  proofOfBurnTxid: 'bb'.repeat(32),
  dataPinned: true
}

describe('#x402PinDedupeMiddleware', () => {
  let sandbox

  beforeEach(() => {
    sandbox = sinon.createSandbox()
  })

  afterEach(() => sandbox.restore())

  function makeCtx (overrides = {}) {
    return {
      method: 'POST',
      path: '/ipfs/generatePinClaim',
      request: { body: { cid: CID, filename: 'test.txt' } },
      ...overrides
    }
  }

  it('returns 200 with the existing claim for an already-pinned CID (no 402 gate)', async () => {
    const checkStub = sandbox.stub().resolves(PINNED)
    const mw = createX402PinDedupeMiddleware({
      config: { apiPrefix: '/ipfs' },
      useCases: { ipfs: { checkAlreadyPinned: checkStub } }
    })
    const ctx = makeCtx()
    let nextCalled = false

    await mw(ctx, async () => { nextCalled = true })

    assert.isFalse(nextCalled, 'must not fall through to the x402 middleware')
    assert.equal(ctx.status, 200)
    assert.deepEqual(ctx.body, PINNED)
    assert.isTrue(checkStub.calledOnceWith({ cid: CID }))
  })

  it('falls through to the paid path for a fresh CID (no pin record)', async () => {
    const mw = createX402PinDedupeMiddleware({
      config: { apiPrefix: '/ipfs' },
      useCases: { ipfs: { checkAlreadyPinned: async () => null } }
    })
    const ctx = makeCtx()
    let nextCalled = false

    await mw(ctx, async () => { nextCalled = true })

    assert.isTrue(nextCalled)
    assert.isUndefined(ctx.body)
  })

  it('fails open to the paid path when the lookup throws', async () => {
    const mw = createX402PinDedupeMiddleware({
      config: { apiPrefix: '/ipfs' },
      useCases: {
        ipfs: {
          checkAlreadyPinned: async () => { throw new Error('lookup failed') }
        }
      }
    })
    const ctx = makeCtx()
    let nextCalled = false

    await mw(ctx, async () => { nextCalled = true })

    assert.isTrue(nextCalled)
    assert.isUndefined(ctx.body)
  })

  it('ignores other paths and non-POST methods', async () => {
    const checkStub = sandbox.stub().resolves(PINNED)
    const mw = createX402PinDedupeMiddleware({
      config: { apiPrefix: '/ipfs' },
      useCases: { ipfs: { checkAlreadyPinned: checkStub } }
    })

    let nextCount = 0
    await mw(makeCtx({ path: '/ipfs/other' }), async () => { nextCount++ })
    await mw(makeCtx({ method: 'GET' }), async () => { nextCount++ })

    assert.equal(nextCount, 2)
    assert.isFalse(checkStub.called)
  })

  it('ignores requests without a cid', async () => {
    const checkStub = sandbox.stub().resolves(PINNED)
    const mw = createX402PinDedupeMiddleware({
      config: { apiPrefix: '/ipfs' },
      useCases: { ipfs: { checkAlreadyPinned: checkStub } }
    })
    let nextCalled = false

    await mw(makeCtx({ request: { body: {} } }), async () => { nextCalled = true })

    assert.isTrue(nextCalled)
    assert.isFalse(checkStub.called)
  })

  it('falls through when use-cases are unavailable or the getUseCases accessor throws', async () => {
    const mw1 = createX402PinDedupeMiddleware({ config: { apiPrefix: '/ipfs' } })
    const mw2 = createX402PinDedupeMiddleware({
      config: { apiPrefix: '/ipfs' },
      getUseCases: () => { throw new Error('not initialized') }
    })
    let nextCount = 0
    await mw1(makeCtx(), async () => { nextCount++ })
    await mw2(makeCtx(), async () => { nextCount++ })
    assert.equal(nextCount, 2)
  })
})
