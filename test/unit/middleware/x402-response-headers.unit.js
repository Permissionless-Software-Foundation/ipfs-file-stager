/* eslint-env mocha */
import { assert } from 'chai'
import http from 'http'
import Koa from 'koa'

import config from '../../../config/index.js'
import { applyX402KoaStack } from '../../../src/middleware/x402-koa-stack.js'
import { encodePaymentSignatureHeader } from '@x402/core/http'

const GOOD = '0x' + 'c'.repeat(40)
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const PAYER = '0x' + 'd'.repeat(40)

// Offline facilitator client: no network. Counts calls so the paid test proves
// the middleware actually verified + settled through the stack.
function makeFakeFacilitatorClient () {
  const calls = { getSupported: 0, verify: 0, settle: 0 }
  return {
    calls,
    async getSupported () {
      calls.getSupported++
      return {
        kinds: [{ x402Version: 2, network: 'eip155:8453', scheme: 'exact' }],
        extensions: [],
        signers: {}
      }
    },
    async verify () {
      calls.verify++
      return { isValid: true, payer: PAYER }
    },
    async settle () {
      calls.settle++
      return { success: true, transaction: '0x' + 'ab'.repeat(32), network: 'eip155:8453' }
    }
  }
}

const fakePricingProvider = {
  async priceRequestBytes () {
    return { usdcAtomic: '10000', usdc: 0.01, asset: USDC_BASE }
  }
}

// Return every value for a header name from Node's rawHeaders array. Node
// emits one entry per duplicate header line, so this exposes duplication that
// res.headers would silently hide by joining.
function headerValues (rawHeaders, name) {
  const lower = String(name).toLowerCase()
  const values = []
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (String(rawHeaders[i]).toLowerCase() === lower) values.push(rawHeaders[i + 1])
  }
  return values
}

function decodeBase64Json (value) {
  return JSON.parse(Buffer.from(String(value), 'base64').toString('utf8'))
}

function startServer (app) {
  return new Promise(resolve => {
    const server = app.listen(0, () => resolve(server))
  })
}

function closeServer (server) {
  return new Promise(resolve => server.close(resolve))
}

function request (port, { headers = {}, body = '{}' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        port,
        method: 'POST',
        path: '/ipfs/generatePinClaim',
        headers: {
          'content-type': 'application/json',
          connection: 'close',
          ...headers
        }
      },
      res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            rawHeaders: res.rawHeaders,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )
    req.on('error', reject)
    req.end(body)
  })
}

function buildApp (facilitatorClient, opts = {}) {
  const app = new Koa()
  if (opts.parseBody) {
    // Mirror koa-body in bin/server.js: parse the JSON body BEFORE the x402
    // stack so the pre-checks see ctx.request.body.
    app.use(async (ctx, next) => {
      if (ctx.method === 'POST') {
        const chunks = []
        for await (const chunk of ctx.req) chunks.push(chunk)
        const raw = Buffer.concat(chunks).toString('utf8')
        try {
          ctx.request.body = raw ? JSON.parse(raw) : {}
        } catch {
          ctx.request.body = {}
        }
      }
      await next()
    })
  }
  applyX402KoaStack(app, {
    config: { ...config, env: 'development' },
    facilitatorClient,
    pricingProvider: opts.pricingProvider || fakePricingProvider,
    getUseCases: opts.getUseCases,
    syncFacilitatorOnStart: true
  })
  app.use(ctx => {
    ctx.body = { success: true, route: 'generatePinClaim' }
  })
  return app
}

describe('#x402 response headers (raw HTTP)', () => {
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
      bazaarEnabled: false,
      network: 'eip155:8453',
      usdcPayToAddress: GOOD,
      minChargeUsdc: 0.01,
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

  it('unpaid POST returns 402 with exactly ONE decodable PAYMENT-REQUIRED header', async () => {
    const facilitator = makeFakeFacilitatorClient()
    const server = await startServer(buildApp(facilitator))
    try {
      const res = await request(server.address().port)

      assert.equal(res.status, 402)
      const values = headerValues(res.rawHeaders, 'PAYMENT-REQUIRED')
      assert.lengthOf(values, 1, 'PAYMENT-REQUIRED must appear exactly once on the wire')
      assert.equal(headerValues(res.rawHeaders, 'PAYMENT-RESPONSE').length, 0)

      const paymentRequired = decodeBase64Json(values[0])
      assert.equal(paymentRequired.x402Version, 2)
      assert.isArray(paymentRequired.accepts)
      assert.lengthOf(paymentRequired.accepts, 1)
      const accept = paymentRequired.accepts[0]
      assert.equal(accept.scheme, 'exact')
      assert.equal(accept.network, 'eip155:8453')
      assert.equal(accept.amount, '10000')
      assert.equal(accept.payTo, GOOD)
      assert.equal(accept.extra.name, 'USD Coin')
      assert.equal(accept.extra.version, '2')

      assert.equal(res.body, '{}')
      assert.equal(facilitator.calls.verify, 0, 'unpaid request must not hit the facilitator')
    } finally {
      await closeServer(server)
    }
  })

  it('paid POST returns 200 with exactly ONE decodable PAYMENT-RESPONSE header', async () => {
    const facilitator = makeFakeFacilitatorClient()
    const server = await startServer(buildApp(facilitator))
    try {
      // x402 v2 payment payload: `accepted` must equal the quote's accept
      // object (that is how @x402/core matches the requirements).
      const paymentPayload = {
        x402Version: 2,
        accepted: {
          scheme: 'exact',
          network: 'eip155:8453',
          amount: '10000',
          asset: USDC_BASE,
          payTo: GOOD,
          maxTimeoutSeconds: 600,
          extra: { name: 'USD Coin', version: '2' }
        },
        payload: {
          signature: '0x' + '11'.repeat(65),
          authorization: {
            from: PAYER,
            to: GOOD,
            value: '10000',
            validAfter: '0',
            validBefore: '9999999999',
            nonce: '0x' + '22'.repeat(32)
          }
        }
      }

      const res = await request(server.address().port, {
        headers: { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(paymentPayload) }
      })

      assert.equal(res.status, 200)
      assert.equal(facilitator.calls.verify, 1)
      assert.equal(facilitator.calls.settle, 1)

      assert.equal(headerValues(res.rawHeaders, 'PAYMENT-REQUIRED').length, 0)
      const values = headerValues(res.rawHeaders, 'PAYMENT-RESPONSE')
      assert.lengthOf(values, 1, 'PAYMENT-RESPONSE must appear exactly once on the wire')

      const settlement = decodeBase64Json(values[0])
      assert.equal(settlement.success, true)
      assert.equal(settlement.transaction, '0x' + 'ab'.repeat(32))
      assert.deepEqual(JSON.parse(res.body), { success: true, route: 'generatePinClaim' })
    } finally {
      await closeServer(server)
    }
  })

  it('CID with a failing stat() returns 409 JSON with no PAYMENT-REQUIRED header and no settlement', async () => {
    const facilitator = makeFakeFacilitatorClient()
    const CID = 'bafybeiajaoslkqayf4neju6tjywgmnsobdho5kfoerh6e3ry2jj46x64ce'
    const stat = async () => { throw new Error('ipfs stat timeout') }
    const server = await startServer(buildApp(facilitator, {
      parseBody: true,
      getUseCases: () => ({
        ipfs: {
          checkAlreadyPinned: async () => null,
          stat
        }
      })
    }))
    try {
      const res = await request(server.address().port, {
        body: JSON.stringify({ cid: CID, filename: 'big.bin' })
      })

      assert.equal(res.status, 409)
      assert.equal(headerValues(res.rawHeaders, 'PAYMENT-REQUIRED').length, 0)
      assert.equal(headerValues(res.rawHeaders, 'PAYMENT-RESPONSE').length, 0)
      const body = JSON.parse(res.body)
      assert.isFalse(body.success)
      assert.equal(body.status, 409)
      assert.equal(body.code, 'CID_NOT_STAGED')
      assert.include(body.message, CID)
      assert.include(body.message, 'No payment taken.')
      assert.equal(facilitator.calls.verify, 0, 'must not verify a payment')
      assert.equal(facilitator.calls.settle, 0, 'must not settle a payment')
    } finally {
      await closeServer(server)
    }
  })

  it('CID success path still returns 402 with a CID-derived quote and stats only once', async () => {
    const facilitator = makeFakeFacilitatorClient()
    const CID = 'bafybeiajaoslkqayf4neju6tjywgmnsobdho5kfoerh6e3ry2jj46x64ce'
    const BIG_BYTES = 10 * 1024 * 1024
    let statCalls = 0
    const bytesPricingProvider = {
      async priceRequestBytes (bytes) {
        const mb = Math.max(1, Math.ceil(bytes / 1e6))
        return { usdcAtomic: String(10000 * mb), usdc: (10000 * mb) / 1e6, satsPerMb: 705 }
      }
    }
    const server = await startServer(buildApp(facilitator, {
      parseBody: true,
      pricingProvider: bytesPricingProvider,
      getUseCases: () => ({
        ipfs: {
          checkAlreadyPinned: async () => null,
          stat: async () => {
            statCalls++
            return { cid: CID, fileSize: BIG_BYTES }
          }
        }
      })
    }))
    try {
      const res = await request(server.address().port, {
        body: JSON.stringify({ cid: CID, filename: 'big.bin' })
      })

      assert.equal(res.status, 402)
      const values = headerValues(res.rawHeaders, 'PAYMENT-REQUIRED')
      assert.lengthOf(values, 1)
      const paymentRequired = decodeBase64Json(values[0])
      assert.equal(paymentRequired.accepts[0].amount, '110000', 'quote must come from the real 10 MB CID size')
      assert.notEqual(paymentRequired.accepts[0].amount, '10000', 'must not quote the floor')
      assert.equal(statCalls, 1, 'pre-check stat must be reused by the 402 quote')
      assert.equal(facilitator.calls.verify, 0)
    } finally {
      await closeServer(server)
    }
  })

  it('declared sizeInMb skips the pre-check stat and still gets the normal 402', async () => {
    const facilitator = makeFakeFacilitatorClient()
    const CID = 'bafybeiajaoslkqayf4neju6tjywgmnsobdho5kfoerh6e3ry2jj46x64ce'
    let statCalls = 0
    const server = await startServer(buildApp(facilitator, {
      parseBody: true,
      getUseCases: () => ({
        ipfs: {
          checkAlreadyPinned: async () => null,
          stat: async () => { statCalls++ }
        }
      })
    }))
    try {
      const res = await request(server.address().port, {
        body: JSON.stringify({ cid: CID, filename: 'big.bin', sizeInMb: 10 })
      })

      assert.equal(res.status, 402)
      assert.lengthOf(headerValues(res.rawHeaders, 'PAYMENT-REQUIRED'), 1)
      assert.equal(statCalls, 0, 'declared size must not trigger a stat')
    } finally {
      await closeServer(server)
    }
  })
})
