/* eslint-env mocha */
import { assert } from 'chai'
import {
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader
} from '@x402/core/http'

import {
  DEFAULT_NETWORK,
  USDC_EIP712_DOMAINS,
  resolveClientConfig,
  assertPrivateKey,
  isEvmAddress,
  getHeaderValue,
  decodeBase64Json,
  decodePaymentRequired,
  normalizeAcceptAmount,
  selectAcceptRequirement,
  lookupEip712Domain,
  hasEvmDomain,
  applyEvmDomainDefaults,
  createX402HttpClient,
  createEvmSigner,
  buildPaymentSignatureHeaders,
  readResponseBody,
  decodeSettlementResponse,
  x402Fetch,
  fetchX402Manifest,
  summarizeManifest
} from '../../../../examples/x402-pin-client.mjs'

const PAY_TO = '0x' + 'a'.repeat(40)
const PAYER = '0x' + 'c'.repeat(40)
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const TEST_KEY = '0x' + '11'.repeat(32)
const FAKE_SIG = '0x' + 'ab'.repeat(65)

function makePaymentRequired (overrides = {}) {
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
        maxTimeoutSeconds: 600,
        extra: { name: 'USD Coin', version: '2' }
      }
    ],
    ...overrides
  }
}

// A strictly offline ClientEvmSigner stub: no viem, no network, no key.
function makeFakeSigner (address = PAYER) {
  return {
    address,
    signTypedData: async () => FAKE_SIG,
    readContract: async () => {
      throw new Error('readContract should not be called for the EIP-3009 path')
    }
  }
}

function makeResponse ({ status = 200, body = {}, headers = {} } = {}) {
  return new Response(JSON.stringify(body), { status, headers })
}

describe('#x402 pin client (examples/x402-pin-client.mjs)', () => {
  describe('#resolveClientConfig / assertPrivateKey', () => {
    it('reads STAGER_URL, EVM_PRIVATE_KEY, BASE_RPC_URL and the demo CID vars', () => {
      const cfg = resolveClientConfig({
        STAGER_URL: 'https://stager.example/',
        EVM_PRIVATE_KEY: TEST_KEY,
        BASE_RPC_URL: 'https://rpc.example',
        X402_DEMO_CID: 'bafycid',
        X402_DEMO_FILENAME: 'test.txt',
        X402_DEMO_SIZE_MB: '2'
      })
      assert.equal(cfg.stagerUrl, 'https://stager.example')
      assert.equal(cfg.privateKey, TEST_KEY)
      assert.equal(cfg.rpcUrl, 'https://rpc.example')
      assert.equal(cfg.network, DEFAULT_NETWORK)
      assert.equal(cfg.cid, 'bafycid')
      assert.equal(cfg.filename, 'test.txt')
      assert.equal(cfg.sizeInMb, 2)
    })

    it('accepts X402_WALLET_KEY as an alias and CANARY_* over the demo vars', () => {
      const cfg = resolveClientConfig({
        X402_WALLET_KEY: TEST_KEY,
        CANARY_CID: 'canarycid',
        CANARY_FILENAME: 'canary.txt',
        CANARY_SIZE_MB: '0.5',
        X402_DEMO_CID: 'other',
        X402_NETWORK: 'eip155:84532'
      })
      assert.equal(cfg.privateKey, TEST_KEY)
      assert.equal(cfg.cid, 'canarycid')
      assert.equal(cfg.filename, 'canary.txt')
      assert.equal(cfg.sizeInMb, 0.5)
      assert.equal(cfg.network, 'eip155:84532')
      assert.isNull(cfg.rpcUrl)
    })

    it('ignores a non-positive or garbage size', () => {
      assert.isUndefined(resolveClientConfig({ X402_DEMO_SIZE_MB: 'abc' }).sizeInMb)
      assert.isUndefined(resolveClientConfig({ X402_DEMO_SIZE_MB: '-1' }).sizeInMb)
      assert.isUndefined(resolveClientConfig({ X402_DEMO_SIZE_MB: '0' }).sizeInMb)
    })

    it('assertPrivateKey accepts a 32-byte hex key and fails closed otherwise', () => {
      assert.equal(assertPrivateKey(TEST_KEY), TEST_KEY)
      assert.throws(() => assertPrivateKey(''), /EVM_PRIVATE_KEY/)
      assert.throws(() => assertPrivateKey('0x1234'), /0x-prefixed 32-byte hex/)
      assert.throws(() => assertPrivateKey('11'.repeat(32)), /0x-prefixed 32-byte hex/)
      assert.throws(() => assertPrivateKey('0x' + 'zz'.repeat(32)), /0x-prefixed 32-byte hex/)
    })

    it('isEvmAddress validates 0x + 40 hex chars', () => {
      assert.isTrue(isEvmAddress(PAY_TO))
      assert.isFalse(isEvmAddress('0x' + 'a'.repeat(39)))
      assert.isFalse(isEvmAddress('not-an-address'))
      assert.isFalse(isEvmAddress(null))
    })
  })

  describe('#getHeaderValue / decodeBase64Json', () => {
    it('reads from a Headers instance and from a plain object (case-insensitive)', () => {
      const headers = new Headers({ 'PAYMENT-REQUIRED': 'abc' })
      assert.equal(getHeaderValue(headers, 'payment-required'), 'abc')
      assert.equal(getHeaderValue({ 'payment-required': 'xyz' }, 'PAYMENT-REQUIRED'), 'xyz')
      assert.isNull(getHeaderValue({}, 'PAYMENT-REQUIRED'))
      assert.isNull(getHeaderValue(null, 'PAYMENT-REQUIRED'))
    })

    it('takes the first value when duplicate headers are joined or array-valued', () => {
      const headers = new Headers()
      headers.append('PAYMENT-REQUIRED', 'first')
      headers.append('PAYMENT-REQUIRED', 'second')
      assert.equal(getHeaderValue(headers, 'PAYMENT-REQUIRED'), 'first')
      assert.equal(getHeaderValue({ 'x-payment-required': ['a', 'b'] }, 'X-PAYMENT-REQUIRED'), 'a')
      assert.equal(getHeaderValue({ 'payment-required': 'b64a, b64a' }, 'PAYMENT-REQUIRED'), 'b64a')
      assert.isNull(getHeaderValue({ 'payment-required': [] }, 'PAYMENT-REQUIRED'))
    })

    it('decodes base64 JSON and throws a labelled error on garbage', () => {
      const encoded = Buffer.from(JSON.stringify({ a: 1 })).toString('base64')
      assert.deepEqual(decodeBase64Json(encoded), { a: 1 })
      assert.throws(
        () => decodeBase64Json(Buffer.from('not json').toString('base64'), 'PAYMENT-REQUIRED header'),
        /Could not decode PAYMENT-REQUIRED header/
      )
    })
  })

  describe('#decodePaymentRequired', () => {
    it('decodes the v2 PAYMENT-REQUIRED header (the wire format the stager emits)', () => {
      const paymentRequired = makePaymentRequired()
      const headers = new Headers({
        'PAYMENT-REQUIRED': encodePaymentRequiredHeader(paymentRequired)
      })
      const decoded = decodePaymentRequired({ headers, body: {} })
      assert.equal(decoded.source, 'header')
      assert.equal(decoded.paymentRequired.x402Version, 2)
      assert.equal(decoded.paymentRequired.accepts[0].amount, '15000')
      assert.equal(decoded.paymentRequired.accepts[0].payTo, PAY_TO)
    })

    it('decodes PAYMENT-REQUIRED when a proxy duplicated the header (fetch joins duplicates)', () => {
      const paymentRequired = makePaymentRequired()
      const encoded = encodePaymentRequiredHeader(paymentRequired)
      const headers = new Headers()
      headers.append('PAYMENT-REQUIRED', encoded)
      headers.append('PAYMENT-REQUIRED', encoded)
      const decoded = decodePaymentRequired({ headers, body: {} })
      assert.equal(decoded.source, 'header')
      assert.equal(decoded.paymentRequired.accepts[0].amount, '15000')
    })

    it('decodes an X-PAYMENT-REQUIRED header alias', () => {
      const paymentRequired = makePaymentRequired()
      const headers = { 'x-payment-required': encodePaymentRequiredHeader(paymentRequired) }
      const decoded = decodePaymentRequired({ headers, body: null })
      assert.equal(decoded.source, 'header')
    })

    it('accepts a v1-style PaymentRequired body (object or JSON string)', () => {
      const paymentRequired = makePaymentRequired()
      const fromObject = decodePaymentRequired({ headers: {}, body: paymentRequired })
      assert.equal(fromObject.source, 'body')
      assert.equal(fromObject.paymentRequired.accepts[0].scheme, 'exact')

      const fromString = decodePaymentRequired({
        headers: {},
        body: JSON.stringify(paymentRequired)
      })
      assert.equal(fromString.source, 'body')
      assert.equal(fromString.paymentRequired.accepts[0].amount, '15000')
    })

    it('throws when neither the header nor a body.accepts payload is present', () => {
      assert.throws(
        () => decodePaymentRequired({ headers: {}, body: {} }),
        /did not carry a PaymentRequired payload/
      )
      assert.throws(
        () => decodePaymentRequired({ headers: {}, body: 'not json' }),
        /did not carry a PaymentRequired payload/
      )
      assert.throws(
        () => decodePaymentRequired({ headers: {}, body: { accepts: [] } }),
        /did not carry a PaymentRequired payload/
      )
    })
  })

  describe('#normalizeAcceptAmount', () => {
    it('reads v2 amount, v1 maxAmountRequired, and value', () => {
      assert.equal(normalizeAcceptAmount({ amount: '15000' }), '15000')
      assert.equal(normalizeAcceptAmount({ maxAmountRequired: '25000' }), '25000')
      assert.equal(normalizeAcceptAmount({ value: '100' }), '100')
    })

    it('rejects zero, negative, non-numeric, and missing amounts', () => {
      assert.isNull(normalizeAcceptAmount({ amount: '0' }))
      assert.isNull(normalizeAcceptAmount({ amount: '-5' }))
      assert.isNull(normalizeAcceptAmount({ amount: '1.5' }))
      assert.isNull(normalizeAcceptAmount({ amount: 'abc' }))
      assert.isNull(normalizeAcceptAmount({}))
      assert.isNull(normalizeAcceptAmount(null))
    })
  })

  describe('#selectAcceptRequirement', () => {
    it('selects the exact accept for the configured network and normalizes amount', () => {
      const paymentRequired = makePaymentRequired({
        accepts: [
          { scheme: 'exact', network: 'eip155:84532', amount: '10000', payTo: PAY_TO },
          { scheme: 'exact', network: 'eip155:8453', amount: '15000', payTo: PAY_TO },
          { scheme: 'permit2', network: 'eip155:8453', amount: '15000', payTo: PAY_TO }
        ]
      })
      const selected = selectAcceptRequirement(paymentRequired, { network: 'eip155:8453' })
      assert.equal(selected.network, 'eip155:8453')
      assert.equal(selected.amount, '15000')
      assert.equal(selected.scheme, 'exact')
    })

    it('normalizes a v1 maxAmountRequired accept', () => {
      const paymentRequired = makePaymentRequired({
        accepts: [
          { scheme: 'exact', network: 'eip155:8453', maxAmountRequired: '42000', payTo: PAY_TO }
        ]
      })
      const selected = selectAcceptRequirement(paymentRequired)
      assert.equal(selected.amount, '42000')
    })

    it('throws when accepts is empty or missing', () => {
      assert.throws(() => selectAcceptRequirement({}), /no accepts array/)
      assert.throws(() => selectAcceptRequirement({ accepts: [] }), /no accepts array/)
      assert.throws(() => selectAcceptRequirement(null), /no accepts array/)
    })

    it('fails closed on wrong scheme, bad payTo, or zero amount', () => {
      assert.throws(
        () => selectAcceptRequirement(makePaymentRequired({
          accepts: [{ scheme: 'permit2', network: 'eip155:8453', amount: '1', payTo: PAY_TO }]
        })),
        /No usable exact accept/
      )
      assert.throws(
        () => selectAcceptRequirement(makePaymentRequired({
          accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '1', payTo: 'nope' }]
        })),
        /No usable exact accept/
      )
      assert.throws(
        () => selectAcceptRequirement(makePaymentRequired({
          accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '0', payTo: PAY_TO }]
        })),
        /No usable exact accept/
      )
    })

    it('fails closed on a network mismatch and lists what was offered', () => {
      const paymentRequired = makePaymentRequired()
      assert.throws(
        () => selectAcceptRequirement(paymentRequired, { network: 'eip155:84532' }),
        /no exact accept for network eip155:84532 \(offered: eip155:8453\)/
      )
    })
  })

  describe('#EIP-712 domain helpers', () => {
    it('looks up the canonical Base USDC domain by network or asset', () => {
      assert.deepEqual(lookupEip712Domain('eip155:8453'), USDC_EIP712_DOMAINS['eip155:8453'])
      assert.deepEqual(lookupEip712Domain('eip155:8453', USDC_BASE), { name: 'USD Coin', version: '2' })
      assert.deepEqual(lookupEip712Domain('eip155:84532'), { name: 'USDC', version: '2' })
      assert.isNull(lookupEip712Domain('eip155:99999', '0x' + '0'.repeat(40)))
    })

    it('hasEvmDomain requires both name and version', () => {
      assert.isTrue(hasEvmDomain({ extra: { name: 'USD Coin', version: '2' } }))
      assert.isFalse(hasEvmDomain({ extra: { name: 'USD Coin' } }))
      assert.isFalse(hasEvmDomain({ extra: {} }))
      assert.isFalse(hasEvmDomain({}))
    })

    it('applyEvmDomainDefaults fills missing name/version and reports patched', () => {
      const missing = { network: 'eip155:8453', asset: USDC_BASE, extra: {} }
      const filled = applyEvmDomainDefaults(missing)
      assert.isTrue(filled.patched)
      assert.deepEqual(filled.requirement.extra, { name: 'USD Coin', version: '2' })
      // does not mutate the input
      assert.deepEqual(missing.extra, {})

      const present = { network: 'eip155:8453', asset: USDC_BASE, extra: { name: 'X', version: '9' } }
      const kept = applyEvmDomainDefaults(present)
      assert.isFalse(kept.patched)
      assert.deepEqual(kept.requirement.extra, { name: 'X', version: '9' })

      const unknown = { network: 'eip155:99999', asset: '0x' + '0'.repeat(40), extra: {} }
      const untouched = applyEvmDomainDefaults(unknown)
      assert.isFalse(untouched.patched)
      assert.deepEqual(untouched.requirement.extra, {})
    })
  })

  describe('#createX402HttpClient / #buildPaymentSignatureHeaders (offline)', () => {
    it('rejects a bogus signer', () => {
      assert.throws(() => createX402HttpClient(null), /requires a signer/)
      assert.throws(
        () => createX402HttpClient({ address: 'nope', signTypedData: async () => FAKE_SIG }),
        /requires a signer/
      )
      assert.throws(
        () => createX402HttpClient({ address: PAYER }),
        /requires a signer/
      )
    })

    it('builds a PAYMENT-SIGNATURE header carrying the EIP-3009 authorization', async () => {
      const httpClient = createX402HttpClient(makeFakeSigner())
      const paymentRequired = makePaymentRequired()

      const { paymentPayload, headers, requirement, patchedDomain } =
        await buildPaymentSignatureHeaders(paymentRequired, {
          httpClient,
          network: 'eip155:8453'
        })

      assert.equal(patchedDomain, false)
      assert.equal(requirement.amount, '15000')
      assert.isString(headers['PAYMENT-SIGNATURE'])
      assert.isAbove(headers['PAYMENT-SIGNATURE'].length, 0)

      const decoded = decodeBase64Json(headers['PAYMENT-SIGNATURE'], 'PAYMENT-SIGNATURE header')
      // The wire form drops undefined keys (e.g. extensions), so compare the
      // fields that matter instead of deep-equalling the in-memory payload.
      assert.equal(decoded.x402Version, paymentPayload.x402Version)
      assert.deepEqual(decoded.payload, paymentPayload.payload)
      assert.deepEqual(decoded.accepted, paymentPayload.accepted)
      assert.equal(decoded.x402Version, 2)
      assert.equal(decoded.accepted.amount, '15000')
      assert.equal(decoded.accepted.payTo, PAY_TO)

      const auth = decoded.payload.authorization
      assert.equal(auth.from.toLowerCase(), PAYER.toLowerCase())
      assert.equal(auth.to.toLowerCase(), PAY_TO.toLowerCase())
      assert.equal(auth.value, '15000')
      assert.match(auth.nonce, /^0x[0-9a-fA-F]{64}$/)
      assert.isAbove(Number(auth.validBefore), Math.floor(Date.now() / 1000))
      assert.equal(decoded.payload.signature, FAKE_SIG)
    })

    it('patches a missing EIP-712 domain with a warning and still builds the header', async () => {
      const httpClient = createX402HttpClient(makeFakeSigner())
      const paymentRequired = makePaymentRequired({
        accepts: [
          {
            scheme: 'exact',
            network: 'eip155:8453',
            amount: '15000',
            asset: USDC_BASE,
            payTo: PAY_TO,
            maxTimeoutSeconds: 600,
            extra: {}
          }
        ]
      })
      const warnings = []
      const { headers, requirement, patchedDomain } = await buildPaymentSignatureHeaders(
        paymentRequired,
        { httpClient, network: 'eip155:8453', log: (m) => warnings.push(m) }
      )
      assert.isTrue(patchedDomain)
      assert.deepEqual(requirement.extra, { name: 'USD Coin', version: '2' })
      assert.isString(headers['PAYMENT-SIGNATURE'])
      assert.equal(warnings.length, 1)
      assert.include(warnings[0], 'missing_eip712_domain')
    })

    it('throws when the domain is missing and the asset is unknown', async () => {
      const httpClient = createX402HttpClient(makeFakeSigner())
      const paymentRequired = makePaymentRequired({
        accepts: [
          {
            scheme: 'exact',
            network: 'eip155:99999',
            amount: '15000',
            asset: '0x' + '0'.repeat(40),
            payTo: PAY_TO,
            maxTimeoutSeconds: 600,
            extra: {}
          }
        ]
      })
      let err = null
      try {
        await buildPaymentSignatureHeaders(paymentRequired, { httpClient, network: 'eip155:99999' })
      } catch (e) {
        err = e
      }
      assert.isNotNull(err)
      assert.include(err.message, 'no EIP-712 domain')
    })

    it('requires an httpClient', async () => {
      let err = null
      try {
        await buildPaymentSignatureHeaders(makePaymentRequired(), {})
      } catch (e) {
        err = e
      }
      assert.isNotNull(err)
      assert.include(err.message, 'requires an x402 HTTP client')
    })
  })

  describe('#createEvmSigner (viem resolved from @x402/evm, offline signing)', () => {
    it('derives the address and signs a typed-data payload with a throwaway key', async () => {
      const signer = await createEvmSigner(TEST_KEY)
      assert.isTrue(isEvmAddress(signer.address))
      assert.equal(signer.address, '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A')

      const signature = await signer.signTypedData({
        domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC_BASE },
        types: {
          TransferWithAuthorization: [
            { name: 'from', type: 'address' },
            { name: 'to', type: 'address' },
            { name: 'value', type: 'uint256' },
            { name: 'validAfter', type: 'uint256' },
            { name: 'validBefore', type: 'uint256' },
            { name: 'nonce', type: 'bytes32' }
          ]
        },
        primaryType: 'TransferWithAuthorization',
        message: {
          from: signer.address,
          to: PAY_TO,
          value: 15000n,
          validAfter: 0n,
          validBefore: 9999999999n,
          nonce: '0x' + '22'.repeat(32)
        }
      })
      assert.match(signature, /^0x[0-9a-fA-F]{130}$/)
    })

    it('produces a real PAYMENT-SIGNATURE payload end-to-end offline', async () => {
      const signer = await createEvmSigner(TEST_KEY)
      const httpClient = createX402HttpClient(signer, { networks: ['eip155:8453'] })
      const { headers, paymentPayload } = await buildPaymentSignatureHeaders(
        makePaymentRequired(),
        { httpClient, network: 'eip155:8453' }
      )
      const decoded = decodeBase64Json(headers['PAYMENT-SIGNATURE'])
      assert.equal(decoded.payload.authorization.from, signer.address)
      assert.equal(decoded.payload.authorization.value, '15000')
      assert.match(decoded.payload.signature, /^0x[0-9a-fA-F]{130}$/)
      assert.deepEqual(decoded.payload, paymentPayload.payload)
      assert.deepEqual(decoded.accepted, paymentPayload.accepted)
    })

    it('readContract fails with a helpful error when BASE_RPC_URL is unset', async () => {
      const signer = await createEvmSigner(TEST_KEY)
      let err = null
      try {
        await signer.readContract({ address: USDC_BASE, abi: [], functionName: 'allowance' })
      } catch (e) {
        err = e
      }
      assert.isNotNull(err)
      assert.include(err.message, 'BASE_RPC_URL')
    })

    it('assertPrivateKey is enforced before viem is loaded', async () => {
      let err = null
      try {
        await createEvmSigner('not-a-key')
      } catch (e) {
        err = e
      }
      assert.isNotNull(err)
      assert.include(err.message, 'EVM_PRIVATE_KEY')
    })
  })

  describe('#readResponseBody / decodeSettlementResponse', () => {
    it('parses JSON, keeps text, and returns null for an empty body', async () => {
      assert.deepEqual(await readResponseBody(makeResponse({ body: { a: 1 } })), { a: 1 })
      assert.equal(await readResponseBody(new Response('plain text')), 'plain text')
      assert.isNull(await readResponseBody(new Response('')))
    })

    it('decodes PAYMENT-RESPONSE when duplicate headers are joined or array-valued', () => {
      const settle = { success: true, transaction: '0x' + '12'.repeat(32), network: 'eip155:8453' }
      const encoded = encodePaymentResponseHeader(settle)
      const headers = new Headers()
      headers.append('PAYMENT-RESPONSE', encoded)
      headers.append('PAYMENT-RESPONSE', encoded)
      assert.deepEqual(decodeSettlementResponse(headers), settle)
      assert.deepEqual(
        decodeSettlementResponse({ 'PAYMENT-RESPONSE': [encoded, encoded] }),
        settle
      )
    })

    it('decodes PAYMENT-RESPONSE and returns null when absent', () => {
      const settle = { success: true, transaction: '0x' + '12'.repeat(32), network: 'eip155:8453' }
      const headers = new Headers({ 'PAYMENT-RESPONSE': encodePaymentResponseHeader(settle) })
      assert.deepEqual(decodeSettlementResponse(headers), settle)
      assert.deepEqual(
        decodeSettlementResponse({ 'x-payment-response': encodePaymentResponseHeader(settle) }),
        settle
      )
      assert.isNull(decodeSettlementResponse(new Headers()))
    })
  })

  describe('#x402Fetch', () => {
    it('sends unpaid, pays on 402, retries with PAYMENT-SIGNATURE, returns settlement + body', async () => {
      const paymentRequired = makePaymentRequired()
      const settle = { success: true, transaction: '0x' + '34'.repeat(32), network: 'eip155:8453' }
      const calls = []

      const fakeFetch = async (url, options) => {
        calls.push({ url, options })
        const paid = Boolean(options.headers && options.headers['PAYMENT-SIGNATURE'])
        if (!paid) {
          return makeResponse({
            status: 402,
            body: {},
            headers: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(paymentRequired) }
          })
        }
        return makeResponse({
          status: 200,
          body: { success: true, paymentTxid: 'aa'.repeat(32), claimTxid: 'bb'.repeat(32) },
          headers: { 'PAYMENT-RESPONSE': encodePaymentResponseHeader(settle) }
        })
      }

      const httpClient = createX402HttpClient(makeFakeSigner())
      const logs = []
      const result = await x402Fetch(
        'https://stager.example/ipfs/generatePinClaim',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cid: 'bafy', filename: 'test.txt' })
        },
        { fetchImpl: fakeFetch, httpClient, network: 'eip155:8453', log: (m) => logs.push(m) }
      )

      assert.equal(calls.length, 2)
      assert.equal(calls[0].url, 'https://stager.example/ipfs/generatePinClaim')
      assert.equal(calls[0].options.method, 'POST')
      assert.isUndefined(calls[0].options.headers['PAYMENT-SIGNATURE'])
      assert.equal(calls[0].options.body, JSON.stringify({ cid: 'bafy', filename: 'test.txt' }))

      assert.isString(calls[1].options.headers['PAYMENT-SIGNATURE'])
      assert.equal(calls[1].options.headers['Content-Type'], 'application/json')
      assert.equal(calls[1].options.body, calls[0].options.body)

      assert.isTrue(result.paid)
      assert.equal(result.status, 200)
      assert.isTrue(result.ok)
      assert.equal(result.firstStatus, 402)
      assert.deepEqual(result.settlement, settle)
      assert.equal(result.body.claimTxid, 'bb'.repeat(32))
      assert.equal(result.requirement.amount, '15000')
      assert.equal(result.paymentRequired.accepts[0].payTo, PAY_TO)
      assert.isAbove(logs.length, 0)
    })

    it('returns paid:false without retrying for a non-402 response', async () => {
      let count = 0
      const fakeFetch = async () => {
        count++
        return makeResponse({ status: 200, body: { ok: true } })
      }
      const result = await x402Fetch('https://stager.example/ipfs/generatePinClaim',
        { method: 'POST', body: '{}' }, { fetchImpl: fakeFetch })
      assert.equal(count, 1)
      assert.isFalse(result.paid)
      assert.equal(result.status, 200)
      assert.deepEqual(result.body, { ok: true })
    })

    it('propagates a 402 decode failure when the body carries no PaymentRequired', async () => {
      const fakeFetch = async () => makeResponse({ status: 402, body: {} })
      let err = null
      try {
        await x402Fetch('https://stager.example/x', { method: 'POST' }, { fetchImpl: fakeFetch })
      } catch (e) {
        err = e
      }
      assert.isNotNull(err)
      assert.include(err.message, 'did not carry a PaymentRequired payload')
    })

    it('throws when no usable fetch implementation exists', async () => {
      let err = null
      try {
        await x402Fetch('https://stager.example/x', {}, { fetchImpl: 'not-a-function' })
      } catch (e) {
        err = e
      }
      assert.isNotNull(err)
      assert.include(err.message, 'No fetch implementation')
    })
  })

  describe('#fetchX402Manifest / summarizeManifest', () => {
    it('GETs /.well-known/x402 and returns the manifest', async () => {
      const manifest = {
        x402Version: 2,
        network: 'eip155:8453',
        facilitator: { url: 'https://f.example' },
        resources: [
          {
            resource: '/ipfs/*',
            accepts: [
              {
                scheme: 'exact',
                network: 'eip155:8453',
                payTo: PAY_TO,
                price: { dynamic: true, minimum: 0.01, currency: 'USDC' },
                extra: { name: 'USD Coin', version: '2' }
              }
            ]
          }
        ]
      }
      const urls = []
      const fakeFetch = async (url) => {
        urls.push(url)
        return makeResponse({ status: 200, body: manifest })
      }
      const out = await fetchX402Manifest('https://stager.example/', { fetchImpl: fakeFetch })
      assert.deepEqual(urls, ['https://stager.example/.well-known/x402'])
      assert.deepEqual(out.manifest, manifest)

      const summary = summarizeManifest(manifest)
      assert.equal(summary.x402Version, 2)
      assert.equal(summary.resource, '/ipfs/*')
      assert.equal(summary.payTo, PAY_TO)
      assert.isTrue(summary.dynamic)
      assert.equal(summary.minimumUsdc, 0.01)
      assert.equal(summary.eip712, 'USD Coin v2')
    })

    it('throws with the URL and status on a non-200 manifest', async () => {
      const fakeFetch = async () => makeResponse({ status: 404, body: { error: 'Not found' } })
      let err = null
      try {
        await fetchX402Manifest('https://stager.example', { fetchImpl: fakeFetch })
      } catch (e) {
        err = e
      }
      assert.isNotNull(err)
      assert.include(err.message, 'https://stager.example/.well-known/x402')
      assert.include(err.message, 'HTTP 404')
    })

    it('requires STAGER_URL', async () => {
      let err = null
      try {
        await fetchX402Manifest('', { fetchImpl: async () => makeResponse({}) })
      } catch (e) {
        err = e
      }
      assert.isNotNull(err)
      assert.include(err.message, 'STAGER_URL is required')
    })
  })
})
