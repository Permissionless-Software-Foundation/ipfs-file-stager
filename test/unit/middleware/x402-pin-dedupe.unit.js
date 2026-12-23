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

  it('returns 200 with the pending claim for a broadcast-but-unconfirmed CID (no charge, no 402)', async () => {
    const claimTxid = 'dd'.repeat(32)
    const checkStub = sandbox.stub().resolves({
      alreadyPinned: false,
      claimPending: true,
      cid: CID,
      claimTxid,
      paymentTxid: 'ab'.repeat(32)
    })
    const mw = createX402PinDedupeMiddleware({
      config: { apiPrefix: '/ipfs' },
      useCases: { ipfs: { checkAlreadyPinned: checkStub } }
    })
    const setCalls = []
    const ctx = makeCtx({
      headers: {},
      set: (key, value) => { setCalls.push([key, value]) }
    })
    let nextCalled = false

    await mw(ctx, async () => { nextCalled = true })

    assert.isFalse(nextCalled, 'must not fall through to the x402 gate')
    assert.equal(ctx.status, 200)
    assert.deepEqual(ctx.body, {
      success: true,
      alreadyPinned: false,
      claimPending: true,
      cid: CID,
      claimTxid,
      paymentTxid: 'ab'.repeat(32)
    })
    // No payment challenge / settlement response headers are set, and no
    // PAYMENT-SIGNATURE header was present on the request.
    assert.isEmpty(setCalls)
    const headerKeys = Object.keys(ctx.headers).map(k => k.toLowerCase())
    assert.notInclude(headerKeys, 'payment-required')
    assert.notInclude(headerKeys, 'payment-response')
    assert.notProperty(ctx.request, 'headers')
    assert.isTrue(checkStub.calledOnceWith({ cid: CID }))
  })

  it('returns 200 for a claim_pending record (paymentTxid, no claimTxid) without charging', async () => {
    const paymentTxid = 'ab'.repeat(32)
    const checkStub = sandbox.stub().resolves({
      alreadyPinned: false,
      claimPending: true,
      cid: CID,
      paymentTxid
    })
    const mw = createX402PinDedupeMiddleware({
      config: { apiPrefix: '/ipfs' },
      useCases: { ipfs: { checkAlreadyPinned: checkStub } }
    })
    const ctx = makeCtx()
    let nextCalled = false

    await mw(ctx, async () => { nextCalled = true })

    assert.isFalse(nextCalled)
    assert.equal(ctx.status, 200)
    assert.deepEqual(ctx.body, {
      success: true,
      alreadyPinned: false,
      claimPending: true,
      cid: CID,
      paymentTxid
    })
    assert.notProperty(ctx.body, 'claimTxid')
  })

  it('returns 200 with claimFailed for a claim-phase failed record without charging', async () => {
    const paymentTxid = 'ab'.repeat(32)
    const checkStub = sandbox.stub().resolves({
      alreadyPinned: false,
      claimPending: true,
      claimFailed: true,
      cid: CID,
      paymentTxid
    })
    const mw = createX402PinDedupeMiddleware({
      config: { apiPrefix: '/ipfs' },
      useCases: { ipfs: { checkAlreadyPinned: checkStub } }
    })
    const ctx = makeCtx()
    let nextCalled = false

    await mw(ctx, async () => { nextCalled = true })

    assert.isFalse(nextCalled)
    assert.equal(ctx.status, 200)
    assert.deepEqual(ctx.body, {
      success: true,
      alreadyPinned: false,
      claimPending: true,
      cid: CID,
      paymentTxid,
      claimFailed: true
    })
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
