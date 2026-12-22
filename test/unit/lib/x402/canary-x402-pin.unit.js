/* eslint-env mocha */
import { assert } from 'chai'
import {
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader
} from '@x402/core/http'

import { runCanary } from '../../../../scripts/canary-x402-pin.mjs'

const PAY_TO = '0x' + 'a'.repeat(40)
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const TEST_KEY = '0x' + '11'.repeat(32)
const PAYMENT_TXID = 'aa'.repeat(32)
const CLAIM_TXID = 'bb'.repeat(32)
const SETTLE_TX = '0x' + 'cd'.repeat(32)
const CANARY_CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'

function makeManifest (overrides = {}) {
  return {
    x402Version: 2,
    network: 'eip155:8453',
    facilitator: { url: 'https://facilitator.example/x402' },
    resources: [
      {
        resource: '/ipfs/*',
        type: 'http',
        x402Version: 2,
        accepts: [
          {
            scheme: 'exact',
            network: 'eip155:8453',
            price: {
              dynamic: true,
              minimum: 0.01,
              currency: 'USDC',
              description: 'council pricing'
            },
            payTo: PAY_TO,
            maxTimeoutSeconds: 120,
            description: 'stager pin claim',
            mimeType: 'application/json',
            extra: { name: 'USD Coin', version: '2' }
          }
        ]
      }
    ],
    ...overrides
  }
}

function makePaymentRequired (acceptOverrides = {}) {
  return {
    x402Version: 2,
    error: 'Payment required',
    resource: {
      url: 'https://stager.example/ipfs/generatePinClaim',
      description: 'pin claim',
      mimeType: 'application/json'
    },
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:8453',
        amount: '15000',
        asset: USDC_BASE,
        payTo: PAY_TO,
        maxTimeoutSeconds: 120,
        extra: { name: 'USD Coin', version: '2' },
        ...acceptOverrides
      }
    ]
  }
}

function jsonResponse (status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers })
}

// A fake deployed stager: manifest, upload, unpaid 402, paid 200.
function makeFakeStager (opts = {}) {
  const calls = []
  const state = { uploads: 0, unpaidClaims: 0, paidClaims: 0 }

  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options, method: options.method || 'GET' })

    if (url.endsWith('/.well-known/x402')) {
      if (opts.manifestStatus) {
        return jsonResponse(opts.manifestStatus, opts.manifestBody || { error: 'nope' })
      }
      return jsonResponse(200, opts.manifest || makeManifest())
    }

    if (url.endsWith('/ipfs/upload')) {
      state.uploads++
      if (opts.uploadStatus) {
        return jsonResponse(opts.uploadStatus, opts.uploadBody || {})
      }
      return jsonResponse(200, { success: true, cid: opts.cid || CANARY_CID })
    }

    if (url.endsWith('/ipfs/generatePinClaim')) {
      const headers = options.headers || {}
      if (!headers['PAYMENT-SIGNATURE']) {
        state.unpaidClaims++
        if (opts.unpaidStatus && opts.unpaidStatus !== 402) {
          return jsonResponse(opts.unpaidStatus, opts.unpaidBody || {})
        }
        if (opts.unpaidBodyWithAccepts) {
          // v1-style PaymentRequired in the body, no header
          return jsonResponse(402, opts.unpaidBodyWithAccepts)
        }
        return jsonResponse(402, {}, {
          'PAYMENT-REQUIRED': encodePaymentRequiredHeader(
            opts.paymentRequired || makePaymentRequired()
          )
        })
      }

      state.paidClaims++
      if (opts.paidStatus && opts.paidStatus !== 200) {
        return jsonResponse(opts.paidStatus, opts.paidBody || {})
      }
      if (opts.paidNoSettlementHeader) {
        return jsonResponse(200, opts.paidBody || {
          success: true,
          paymentTxid: PAYMENT_TXID,
          claimTxid: CLAIM_TXID
        })
      }
      const settle = opts.settlement || {
        success: true,
        transaction: SETTLE_TX,
        network: 'eip155:8453',
        payer: '0x' + '11'.repeat(20)
      }
      return jsonResponse(
        200,
        opts.paidBody || {
          success: true,
          paymentTxid: PAYMENT_TXID,
          claimTxid: CLAIM_TXID,
          x402: {
            payer: '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A',
            scheme: 'exact',
            network: 'eip155:8453',
            reference: '0x' + 'ee'.repeat(32),
            facilitator: 'dexter',
            amountAtomic: '15000',
            amountUsdc: 0.015
          }
        },
        { 'PAYMENT-RESPONSE': encodePaymentResponseHeader(settle) }
      )
    }

    throw new Error(`fake stager: unexpected request ${options.method || 'GET'} ${url}`)
  }

  return { fetchImpl, calls, state }
}

function baseEnv (overrides = {}) {
  return {
    STAGER_URL: 'https://stager.example',
    EVM_PRIVATE_KEY: TEST_KEY,
    ...overrides
  }
}

function quiet () {
  const lines = []
  return { lines, log: (msg) => lines.push(msg) }
}

describe('#x402 canary (scripts/canary-x402-pin.mjs, offline fake stager)', () => {
  it('passes the full flow: manifest -> upload -> 402 -> pay -> 200 -> receipts', async () => {
    const stager = makeFakeStager()
    const { lines, log } = quiet()

    const result = await runCanary({ env: baseEnv(), fetchImpl: stager.fetchImpl, log })

    assert.isTrue(result.ok, `canary failed: ${result.error && result.error.message}`)
    assert.equal(result.failedStep, undefined)
    assert.equal(stager.state.uploads, 1)
    assert.equal(stager.state.unpaidClaims, 1)
    assert.equal(stager.state.paidClaims, 1)

    // The paid retry carried a PAYMENT-SIGNATURE header.
    const paidCall = stager.calls.find(c =>
      c.url.endsWith('/ipfs/generatePinClaim') && c.options.headers['PAYMENT-SIGNATURE']
    )
    assert.isDefined(paidCall)
    assert.equal(paidCall.options.method, 'POST')

    // Receipts block carries all three references.
    assert.include(result.receipts, 'x402 PIN CLAIM CANARY RECEIPTS')
    assert.include(result.receipts, SETTLE_TX)
    assert.include(result.receipts, PAYMENT_TXID)
    assert.include(result.receipts, CLAIM_TXID)
    assert.include(result.receipts, CANARY_CID)
    assert.include(result.receipts, '0.015 USDC')

    // Step-by-step log lines + PASS marker.
    const joined = lines.join('\n')
    assert.include(joined, '[canary] step 1: configuration')
    assert.include(joined, '[canary] step 2: GET /.well-known/x402')
    assert.include(joined, '[canary] PASS')
    // The private key must never be printed.
    assert.notInclude(joined, TEST_KEY)
  })

  it('skips the upload step when CANARY_CID / CANARY_FILENAME are provided', async () => {
    const stager = makeFakeStager()
    const result = await runCanary({
      env: baseEnv({ CANARY_CID: 'bafypreloaded', CANARY_FILENAME: 'pre.txt' }),
      fetchImpl: stager.fetchImpl,
      log: () => {}
    })
    assert.isTrue(result.ok, result.error && result.error.message)
    assert.equal(stager.state.uploads, 0)
    assert.isFalse(stager.calls.some(c => c.url.endsWith('/ipfs/upload')))
    assert.include(result.receipts, 'bafypreloaded / pre.txt')
  })

  it('accepts a v1-style 402 body with accepts[] instead of a header', async () => {
    const stager = makeFakeStager({
      unpaidBodyWithAccepts: {
        x402Version: 2,
        accepts: makePaymentRequired().accepts
      }
    })
    const result = await runCanary({ env: baseEnv(), fetchImpl: stager.fetchImpl, log: () => {} })
    assert.isTrue(result.ok, result.error && result.error.message)
  })

  it('fails at step 1 when STAGER_URL is missing', async () => {
    const stager = makeFakeStager()
    const { lines, log } = quiet()
    const result = await runCanary({
      env: { EVM_PRIVATE_KEY: TEST_KEY },
      fetchImpl: stager.fetchImpl,
      log
    })
    assert.isFalse(result.ok)
    assert.equal(result.failedStep, 1)
    assert.include(result.error.message, 'STAGER_URL is required')
    assert.equal(stager.calls.length, 0)
    assert.include(lines.join('\n'), '[canary] FAIL')
  })

  it('fails at step 1 on a malformed private key', async () => {
    const stager = makeFakeStager()
    const result = await runCanary({
      env: baseEnv({ EVM_PRIVATE_KEY: 'nope' }),
      fetchImpl: stager.fetchImpl,
      log: () => {}
    })
    assert.isFalse(result.ok)
    assert.equal(result.failedStep, 1)
    assert.include(result.error.message, 'EVM_PRIVATE_KEY')
  })

  it('fails at step 2 when the manifest is not x402 v2', async () => {
    const stager = makeFakeStager({ manifest: makeManifest({ x402Version: 1 }) })
    const result = await runCanary({ env: baseEnv(), fetchImpl: stager.fetchImpl, log: () => {} })
    assert.isFalse(result.ok)
    assert.equal(result.failedStep, 2)
    assert.include(result.error.message, 'manifest x402Version is 1, expected 2')
  })

  it('fails at step 2 when the manifest has no dynamic pricing accept', async () => {
    const manifest = makeManifest()
    manifest.resources[0].accepts[0].price.dynamic = false
    const stager = makeFakeStager({ manifest })
    const result = await runCanary({ env: baseEnv(), fetchImpl: stager.fetchImpl, log: () => {} })
    assert.isFalse(result.ok)
    assert.equal(result.failedStep, 2)
    assert.include(result.error.message, 'price.dynamic is not true')
  })

  it('fails at step 2 when the manifest request 404s', async () => {
    const stager = makeFakeStager({ manifestStatus: 404 })
    const result = await runCanary({ env: baseEnv(), fetchImpl: stager.fetchImpl, log: () => {} })
    assert.isFalse(result.ok)
    assert.equal(result.failedStep, 2)
    assert.include(result.error.message, 'HTTP 404')
  })

  it('fails at step 4 when the claim route is not 402-protected', async () => {
    const stager = makeFakeStager({ unpaidStatus: 200, unpaidBody: { success: true } })
    const result = await runCanary({ env: baseEnv(), fetchImpl: stager.fetchImpl, log: () => {} })
    assert.isFalse(result.ok)
    assert.equal(result.failedStep, 4)
    assert.include(result.error.message, 'expected HTTP 402')
  })

  it('fails at step 4 when the 402 accept has amount 0', async () => {
    const stager = makeFakeStager({ paymentRequired: makePaymentRequired({ amount: '0' }) })
    const result = await runCanary({ env: baseEnv(), fetchImpl: stager.fetchImpl, log: () => {} })
    assert.isFalse(result.ok)
    assert.equal(result.failedStep, 4)
    assert.include(result.error.message, 'No usable exact accept')
  })

  it('fails at step 4 when the 402 accept is missing the EIP-712 domain', async () => {
    const stager = makeFakeStager({ paymentRequired: makePaymentRequired({ extra: {} }) })
    const result = await runCanary({ env: baseEnv(), fetchImpl: stager.fetchImpl, log: () => {} })
    assert.isFalse(result.ok)
    assert.equal(result.failedStep, 4)
    assert.include(result.error.message, 'missing the EIP-712 domain')
  })

  it('fails at step 4 when the 402 payTo does not match the manifest', async () => {
    const stager = makeFakeStager({
      paymentRequired: makePaymentRequired({ payTo: '0x' + 'f'.repeat(40) })
    })
    const result = await runCanary({ env: baseEnv(), fetchImpl: stager.fetchImpl, log: () => {} })
    assert.isFalse(result.ok)
    assert.equal(result.failedStep, 4)
    assert.include(result.error.message, 'does not match manifest payTo')
  })

  it('fails at step 6 when the paid retry is not HTTP 200', async () => {
    const stager = makeFakeStager({ paidStatus: 500, paidBody: { error: 'boom' } })
    const result = await runCanary({ env: baseEnv(), fetchImpl: stager.fetchImpl, log: () => {} })
    assert.isFalse(result.ok)
    assert.equal(result.failedStep, 6)
    assert.include(result.error.message, 'paid retry returned HTTP 500')
  })

  it('fails at step 6 when the settlement header is missing', async () => {
    const stager = makeFakeStager({ paidNoSettlementHeader: true })
    const result = await runCanary({ env: baseEnv(), fetchImpl: stager.fetchImpl, log: () => {} })
    assert.isFalse(result.ok)
    assert.equal(result.failedStep, 6)
    assert.include(result.error.message, 'no PAYMENT-RESPONSE settlement header')
  })

  it('fails at step 6 when settlement reported failure', async () => {
    const stager = makeFakeStager({
      settlement: { success: false, transaction: '', errorReason: 'invalid_signature' }
    })
    const result = await runCanary({ env: baseEnv(), fetchImpl: stager.fetchImpl, log: () => {} })
    assert.isFalse(result.ok)
    assert.equal(result.failedStep, 6)
    assert.include(result.error.message, 'settlement reported failure')
  })

  it('fails at step 6 when the claim receipt is missing claimTxid', async () => {
    const stager = makeFakeStager({
      paidBody: { success: true, paymentTxid: PAYMENT_TXID }
    })
    const result = await runCanary({ env: baseEnv(), fetchImpl: stager.fetchImpl, log: () => {} })
    assert.isFalse(result.ok)
    assert.equal(result.failedStep, 6)
    assert.include(result.error.message, 'claimTxid is not a 64-hex txid')
  })

  it('adopts the manifest network when X402_NETWORK is not set', async () => {
    const stager = makeFakeStager({
      manifest: makeManifest({
        network: 'eip155:84532',
        resources: [
          {
            resource: '/ipfs/*',
            accepts: [
              {
                scheme: 'exact',
                network: 'eip155:84532',
                payTo: PAY_TO,
                price: { dynamic: true, minimum: 0.01, currency: 'USDC' },
                extra: { name: 'USDC', version: '2' }
              }
            ]
          }
        ]
      }),
      paymentRequired: makePaymentRequired({
        network: 'eip155:84532',
        extra: { name: 'USDC', version: '2' }
      })
    })
    const result = await runCanary({ env: baseEnv(), fetchImpl: stager.fetchImpl, log: () => {} })
    assert.isTrue(result.ok, result.error && result.error.message)
    assert.include(result.receipts, 'network           : eip155:84532')
  })
})
