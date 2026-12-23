/* eslint-env mocha */
import { assert } from 'chai'
import sinon from 'sinon'

import { createX402CidSizeGuardMiddleware } from '../../../src/middleware/x402-cid-size-guard.js'
import { createCidSizeResolver } from '../../../src/lib/x402/cid-size-resolver.js'

const CID = 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m'
const BIG_FILE_BYTES = 10485760

describe('#x402CidSizeGuardMiddleware', () => {
  let sandbox

  beforeEach(() => {
    sandbox = sinon.createSandbox()
  })

  afterEach(() => sandbox.restore())

  function makeCtx (overrides = {}) {
    const headers = {}
    return {
      method: 'POST',
      path: '/ipfs/generatePinClaim',
      request: { body: { cid: CID, filename: 'big.bin' } },
      headers,
      set (name, value) { headers[String(name).toLowerCase()] = value },
      get (name) { return headers[String(name).toLowerCase()] },
      ...overrides
    }
  }

  function makeGuard (resolveSizeBytes, opts = {}) {
    return createX402CidSizeGuardMiddleware({
      config: { apiPrefix: '/ipfs' },
      resolveSizeBytes,
      warn: () => {},
      ...opts
    })
  }

  it('returns 409 JSON with no PAYMENT-REQUIRED header when stat() fails', async () => {
    const stat = sandbox.stub().rejects(new Error('not found'))
    const resolver = createCidSizeResolver({ stat })
    const mw = makeGuard(resolver.resolveSizeBytes)
    const ctx = makeCtx()
    let nextCalled = false

    await mw(ctx, async () => { nextCalled = true })

    assert.isFalse(nextCalled, 'must not fall through to the 402 gate')
    assert.equal(ctx.status, 409)
    assert.deepEqual(ctx.body, {
      success: false,
      status: 409,
      code: 'CID_NOT_STAGED',
      message: `CID ${CID} is not staged (size unknown) — POST /ipfs/upload first, then request a quote. No payment taken.`
    })
    assert.isUndefined(ctx.headers['payment-required'], 'no PAYMENT-REQUIRED header')
    assert.isUndefined(ctx.headers['x-payment-required'])
    assert.isTrue(stat.calledOnceWith({ cid: CID }))
  })

  it('returns 409 JSON when stat() times out', async () => {
    const stat = () => new Promise(() => {})
    const resolver = createCidSizeResolver({ stat, statTimeoutMs: 20 })
    const mw = makeGuard(resolver.resolveSizeBytes)
    const ctx = makeCtx()
    let nextCalled = false

    await mw(ctx, async () => { nextCalled = true })

    assert.isFalse(nextCalled)
    assert.equal(ctx.status, 409)
    assert.isFalse(ctx.body.success)
    assert.equal(ctx.body.status, 409)
    assert.equal(ctx.body.code, 'CID_NOT_STAGED')
    assert.include(ctx.body.message, CID)
    assert.isUndefined(ctx.headers['payment-required'])
  })

  it('returns 409 JSON when no resolver is wired (never falls back to the floor quote)', async () => {
    const mw = createX402CidSizeGuardMiddleware({ config: { apiPrefix: '/ipfs' } })
    const ctx = makeCtx()
    let nextCalled = false

    await mw(ctx, async () => { nextCalled = true })

    assert.isFalse(nextCalled)
    assert.equal(ctx.status, 409)
    assert.equal(ctx.body.status, 409)
    assert.equal(ctx.body.code, 'CID_NOT_STAGED')
    assert.isUndefined(ctx.headers['payment-required'])
  })

  it('falls through on a successful stat and caches the size for the 402 quote', async () => {
    const stat = sandbox.stub().resolves({ cid: CID, fileSize: BIG_FILE_BYTES })
    const resolver = createCidSizeResolver({ stat })
    const mw = makeGuard(resolver.resolveSizeBytes)
    const ctx = makeCtx()
    let nextCalled = false

    await mw(ctx, async () => { nextCalled = true })

    assert.isTrue(nextCalled)
    assert.isUndefined(ctx.body)
    assert.isTrue(stat.calledOnceWith({ cid: CID }))

    // A second lookup (the 402 quote) reuses the cached size: no double stat.
    const bytes = await resolver.resolveSizeBytes(CID)
    assert.equal(bytes, BIG_FILE_BYTES)
    assert.isTrue(stat.calledOnce, 'the pre-check stat must be shared with the 402 quote')
  })

  it('skips the stat when a sizeInMb is declared', async () => {
    const stat = sandbox.stub().resolves({ cid: CID, fileSize: BIG_FILE_BYTES })
    const resolver = createCidSizeResolver({ stat })
    const mw = makeGuard(resolver.resolveSizeBytes)
    const ctx = makeCtx({
      request: { body: { cid: CID, filename: 'big.bin', sizeInMb: 10 } }
    })
    let nextCalled = false

    await mw(ctx, async () => { nextCalled = true })

    assert.isTrue(nextCalled)
    assert.isUndefined(ctx.body)
    assert.isFalse(stat.called, 'declared size must not trigger a pre-check stat')
  })

  it('skips the stat when the declared size is in the query string', async () => {
    const stat = sandbox.stub().resolves({ cid: CID, fileSize: BIG_FILE_BYTES })
    const resolver = createCidSizeResolver({ stat })
    const mw = makeGuard(resolver.resolveSizeBytes)
    const ctx = makeCtx({
      request: { body: { cid: CID, filename: 'big.bin' }, query: { sizeInMb: '10' } }
    })
    let nextCalled = false

    await mw(ctx, async () => { nextCalled = true })

    assert.isTrue(nextCalled)
    assert.isFalse(stat.called)
  })

  it('ignores other paths, non-POST methods, and requests without a cid', async () => {
    const resolveSizeBytes = sandbox.stub().resolves(BIG_FILE_BYTES)
    const mw = makeGuard(resolveSizeBytes)
    let nextCount = 0

    await mw(makeCtx({ path: '/ipfs/other' }), async () => { nextCount++ })
    await mw(makeCtx({ path: '/.well-known/x402' }), async () => { nextCount++ })
    await mw(makeCtx({ method: 'GET' }), async () => { nextCount++ })
    await mw(makeCtx({ request: { body: {} } }), async () => { nextCount++ })
    await mw(makeCtx({ request: { body: { cid: '   ' } } }), async () => { nextCount++ })

    assert.equal(nextCount, 5)
    assert.isFalse(resolveSizeBytes.called)
  })
})
