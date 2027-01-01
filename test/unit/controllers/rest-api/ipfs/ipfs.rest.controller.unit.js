/*
  Unit tests for the REST API handler for the /ipfs endpoints.
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'

// Local libraries
import IpfsApiController from '../../../../../src/controllers/rest-api/ipfs/controller.js'
import adapters from '../../../mocks/adapters/index.js'
import UseCasesMock from '../../../mocks/use-cases/index.js'

import { context as mockContext } from '../../../mocks/ctx-mock.js'
let uut
let sandbox
let ctx

describe('#IPFS REST API', () => {
  before(async () => {
  })

  beforeEach(() => {
    const useCases = new UseCasesMock()

    uut = new IpfsApiController({ adapters, useCases })
    uut.config.enableBchPayments = true

    sandbox = sinon.createSandbox()

    // Mock the context object.
    ctx = mockContext()
  })

  afterEach(() => sandbox.restore())

  describe('#constructor', () => {
    it('should throw an error if adapters are not passed in', () => {
      try {
        uut = new IpfsApiController()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Adapters library required when instantiating /ipfs REST Controller.'
        )
      }
    })

    it('should throw an error if useCases are not passed in', () => {
      try {
        uut = new IpfsApiController({ adapters })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Use Cases library required when instantiating /ipfs REST Controller.'
        )
      }
    })
  })

  describe('#GET /status', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.adapters.ipfs, 'getStatus').rejects(new Error('test error'))

        await uut.getStatus(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.adapters.ipfs, 'getStatus').resolves({ a: 'b' })

      await uut.getStatus(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.property(ctx.body, 'status')
      assert.equal(ctx.body.status.a, 'b')
    })
  })

  describe('#POST /peers', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.adapters.ipfs, 'getPeers').rejects(new Error('test error'))

        ctx.request.body = {
          showAll: true
        }

        await uut.getPeers(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.adapters.ipfs, 'getPeers').resolves({ a: 'b' })

      ctx.request.body = {
        showAll: true
      }

      await uut.getPeers(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.property(ctx.body, 'peers')
      assert.equal(ctx.body.peers.a, 'b')
    })
  })

  describe('#POST /relays', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.adapters.ipfs, 'getRelays').rejects(new Error('test error'))

        await uut.getRelays(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.adapters.ipfs, 'getRelays').resolves({ a: 'b' })

      await uut.getRelays(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.property(ctx.body, 'relays')
      assert.equal(ctx.body.relays.a, 'b')
    })
  })

  describe('#POST /connect', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.adapters.ipfs.ipfsCoordAdapter.ipfsCoord.adapters.ipfs, 'connectToPeer').rejects(new Error('test error'))

        ctx.request.body = {
          multiaddr: '/ip4/161.35.99.207/tcp/4001/p2p/12D3KooWDtj9cfj1SKuLbDNKvKRKSsGN8qivq9M8CYpLPDpcD5pu'
        }

        await uut.connect(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.adapters.ipfs.ipfsCoordAdapter.ipfsCoord.adapters.ipfs, 'connectToPeer').resolves({ success: true })

      ctx.request.body = {
        multiaddr: '/ip4/161.35.99.207/tcp/4001/p2p/12D3KooWDtj9cfj1SKuLbDNKvKRKSsGN8qivq9M8CYpLPDpcD5pu'
      }

      await uut.connect(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.property(ctx.body, 'success')
      assert.equal(ctx.body.success, true)
    })
  })

  describe('#POST /getPaymentAddr', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.useCases.ipfs, 'getPaymentAddr').rejects(new Error('test error'))

        ctx.request.body = {
          sizeInMb: 1
        }

        await uut.getPaymentAddr(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })
    it('should return 501 if bchPayment is not enabled', async () => {
      try {
        // Force an error
        uut.config.enableBchPayments = false
        sandbox.stub(uut.useCases.ipfs, 'getPaymentAddr').rejects(new Error('test error'))

        ctx.request.body = {
          sizeInMb: 1
        }

        await uut.getPaymentAddr(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 501)
        assert.include(err.message, 'BCH payments are not enabled in this instance of ipfs-file-stager.')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.useCases.ipfs, 'getPaymentAddr').resolves({ success: true })

      ctx.request.body = {
        sizeInMb: 1
      }

      await uut.getPaymentAddr(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.property(ctx.body, 'success')
      assert.equal(ctx.body.success, true)
    })
  })

  describe('#POST /getBchCost', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.useCases.ipfs, 'getBchCost').rejects(new Error('test error'))

        ctx.request.body = {
          sizeInMb: 1
        }

        await uut.getBchCost(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.useCases.ipfs, 'getBchCost').resolves({ success: true })

      ctx.request.body = {
        sizeInMb: 1
      }

      await uut.getBchCost(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.property(ctx.body, 'success')
      assert.equal(ctx.body.success, true)
    })
  })

  describe('#handleError', () => {
    it('should still throw error if there is no message', () => {
      try {
        const err = {
          status: 404
        }

        uut.handleError(ctx, err)
      } catch (err) {
        assert.include(err.message, 'Not Found')
      }
    })

    it('should throw error with message', () => {
      try {
        const err = {
          status: 422,
          message: 'test error'
        }

        uut.handleError(ctx, err)
      } catch (err) {
        assert.include(err.message, 'test error')
      }
    })
  })

  describe('#getThisNode', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        // sandbox.stub(uut.adapters.ipfs.ipfsCoordAdapter.ipfsCoord, 'thisNode').rejects(new Error('test error'))
        uut.adapters.ipfs.ipfsCoordAdapter = {}

        ctx.request.body = {}

        await uut.getThisNode(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        // console.log('err: ', err)
        assert.equal(err.status, 422)
        assert.include(err.message, 'Cannot read')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      // sandbox.stub(uut.adapters.ipfs.ipfsCoordAdapter.ipfsCoord.adapters.ipfs, 'connectToPeer').resolves({ success: true })

      uut.adapters.ipfs.ipfsCoordAdapter = {
        ipfsCoord: {
          thisNode: {}
        }
      }

      ctx.request.body = {}

      await uut.getThisNode(ctx)

      assert.property(ctx.body, 'thisNode')
    })
  })
  describe('#upload', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        ctx.request.body = {}

        await uut.upload(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        // console.log('err: ', err)
        assert.equal(err.status, 422)
        assert.include(err.message, 'Cannot read')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.useCases.ipfs, 'upload').resolves({ cid: 'uploaded cid' })

      ctx.request.files = {}

      await uut.upload(ctx)

      assert.property(ctx.body, 'cid')
    })
  })
  describe('#stat', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        await uut.stat(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        // console.log('err: ', err)
        assert.equal(err.status, 422)
        assert.include(err.message, 'Cannot read')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.useCases.ipfs, 'stat').resolves({ fileSize: 1 })
      ctx.params = {
        cid: 'cid'
      }

      await uut.stat(ctx)

      assert.property(ctx.body, 'fileSize')
    })
  })
  describe('#createPinClaim', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        await uut.createPinClaim(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        // console.log('err: ', err)
        assert.equal(err.status, 422)
        assert.include(err.message, 'Cannot')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.useCases.ipfs, 'createPinClaim').resolves({ success: true })
      ctx.request.body = {}

      await uut.createPinClaim(ctx)

      assert.property(ctx.body, 'success')
    })
  })

  describe('#generatePinClaim', () => {
    function encodePayment (payloadObj) {
      return Buffer.from(JSON.stringify(payloadObj)).toString('base64')
    }

    it('should return 200 status on success and pass the x402 payment to the use case', async () => {
      const paymentHeader = encodePayment({
        x402Version: 2,
        scheme: 'exact',
        network: 'eip155:8453',
        payload: { authorization: { from: '0x' + 'c'.repeat(40), value: '11000' } }
      })
      ctx.get = (name) => (name.toLowerCase() === 'payment-signature' ? paymentHeader : undefined)
      ctx.request.body = { cid: 'bafy', filename: 'f.txt', sizeInMb: 1 }

      const stub = sandbox.stub(uut.useCases.ipfs, 'generatePinClaim').resolves({
        success: true,
        paymentTxid: 'bch-txid',
        claimTxid: 'claim-txid'
      })

      await uut.generatePinClaim(ctx)

      assert.propertyVal(ctx.body, 'success', true)
      assert.isTrue(stub.calledOnce)
      const args = stub.firstCall.args[0]
      assert.equal(args.cid, 'bafy')
      assert.equal(args.filename, 'f.txt')
      assert.equal(args.sizeInMb, 1)
      assert.equal(args.x402Payment.amountAtomic, '11000')
    })

    it('should accept the fileSizeInMegabytes alias for the size hint', async () => {
      ctx.request.body = { cid: 'bafy', filename: 'f.txt', fileSizeInMegabytes: 2 }
      const stub = sandbox.stub(uut.useCases.ipfs, 'generatePinClaim').resolves({ success: true })

      await uut.generatePinClaim(ctx)

      assert.equal(stub.firstCall.args[0].sizeInMb, 2)
    })

    it('should return 422 status on biz logic error', async () => {
      try {
        sandbox.stub(uut.useCases.ipfs, 'generatePinClaim').rejects(new Error('x402 claim failed'))
        ctx.request.body = { cid: 'bafy', filename: 'f.txt', sizeInMb: 1 }

        await uut.generatePinClaim(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'x402 claim failed')
      }
    })

    it('should propagate a 402 when the payment is rejected', async () => {
      try {
        const err402 = new Error('underpaid')
        err402.status = 402
        sandbox.stub(uut.useCases.ipfs, 'generatePinClaim').rejects(err402)
        ctx.request.body = { cid: 'bafy', filename: 'f.txt', sizeInMb: 1 }

        await uut.generatePinClaim(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 402)
        assert.include(err.message, 'underpaid')
      }
    })

    it('should set 202 when the async flow returns claimPending:true', async () => {
      ctx.request.body = { cid: 'bafy', filename: 'f.txt' }
      const stub = sandbox.stub(uut.useCases.ipfs, 'generatePinClaim').resolves({
        success: true,
        claimPending: true,
        cid: 'bafy',
        paymentTxid: 'bch-txid'
      })

      await uut.generatePinClaim(ctx)

      assert.isTrue(stub.calledOnce)
      assert.equal(ctx.status, 202)
      assert.isTrue(ctx.body.claimPending)
    })

    it('should set 200 when the sync flow returns a claimTxid', async () => {
      ctx.request.body = { cid: 'bafy', filename: 'f.txt' }
      sandbox.stub(uut.useCases.ipfs, 'generatePinClaim').resolves({
        success: true,
        paymentTxid: 'bch-txid',
        claimTxid: 'claim-txid'
      })

      await uut.generatePinClaim(ctx)

      assert.equal(ctx.status, 200)
    })
  })

  describe('#getClaimStatus', () => {
    it('should return the claim status body for a known CID', async () => {
      ctx.params = { cid: 'bafy' }
      const payload = { status: 'pending', cid: 'bafy', paymentTxid: 'txid' }
      const stub = sandbox.stub(uut.useCases.ipfs, 'getClaimStatus').resolves(payload)

      await uut.getClaimStatus(ctx)

      assert.isTrue(stub.calledOnceWith({ cid: 'bafy' }))
      assert.deepEqual(ctx.body, payload)
    })

    it('should return 404 when there is no claim record for the CID', async () => {
      ctx.params = { cid: 'unknown-cid' }
      sandbox.stub(uut.useCases.ipfs, 'getClaimStatus').resolves(null)

      try {
        await uut.getClaimStatus(ctx)
        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 404)
        assert.include(err.message, 'No claim record for CID unknown-cid')
      }
    })
  })

  describe('#pinByPayment', () => {
    const TXID = 'be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c'

    it('should return 200 with the payment + pins document', async () => {
      ctx.params = { txid: TXID }
      const payload = {
        schemaVersion: 1,
        success: true,
        payment: { paymentTxid: TXID },
        pins: [{ cid: 'bafy', pinStatus: 'pinned' }]
      }
      const stub = sandbox.stub(uut.useCases.ipfs, 'getPinByPayment').resolves(payload)

      await uut.pinByPayment(ctx)

      assert.isTrue(stub.calledOnceWith({ txid: TXID }))
      assert.equal(ctx.status, 200)
      assert.deepEqual(ctx.body, payload)
    })

    it('should return 202 + Retry-After when the claim is still pending', async () => {
      ctx.params = { txid: TXID }
      const payload = {
        schemaVersion: 1,
        success: true,
        claimPending: true,
        paymentTxid: TXID,
        retryAfter: 15,
        payment: { paymentTxid: TXID },
        pins: []
      }
      sandbox.stub(uut.useCases.ipfs, 'getPinByPayment').resolves(payload)

      await uut.pinByPayment(ctx)

      assert.equal(ctx.status, 202)
      assert.equal(ctx.response.get('Retry-After'), '15')
      assert.isTrue(ctx.body.claimPending)
    })

    it('should return 404 with the PAYMENT_NOT_FOUND code when nothing backs the txid', async () => {
      ctx.params = { txid: TXID }
      const err404 = new Error(`No pin claim is backed by payment txid ${TXID}.`)
      err404.status = 404
      err404.code = 'PAYMENT_NOT_FOUND'
      sandbox.stub(uut.useCases.ipfs, 'getPinByPayment').rejects(err404)

      await uut.pinByPayment(ctx)

      assert.equal(ctx.status, 404)
      assert.deepEqual(ctx.body, {
        success: false,
        status: 'PAYMENT_NOT_FOUND',
        message: `No pin claim is backed by payment txid ${TXID}.`
      })
    })

    it('should return 422 for a malformed txid', async () => {
      ctx.params = { txid: 'not-a-txid' }
      const err422 = new Error('txid must be a 64-character hex transaction ID.')
      err422.status = 422
      sandbox.stub(uut.useCases.ipfs, 'getPinByPayment').rejects(err422)

      await uut.pinByPayment(ctx)

      assert.equal(ctx.status, 422)
      assert.isFalse(ctx.body.success)
      assert.equal(ctx.body.status, 422)
      assert.equal(ctx.body.error, 'Unprocessable Entity')
      assert.include(ctx.body.message, '64-character hex')
    })

    it('should return 500 for an unexpected error (not 422)', async () => {
      ctx.params = { txid: TXID }
      sandbox.stub(uut.useCases.ipfs, 'getPinByPayment').rejects(new Error('indexer down'))

      await uut.pinByPayment(ctx)

      assert.equal(ctx.status, 500)
      assert.isFalse(ctx.body.success)
      assert.equal(ctx.body.status, 500)
      assert.include(ctx.body.message, 'indexer down')
    })
  })

  describe('#downloadFile', () => {
    const VALID_CID = 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m'

    it('should return 400 on an invalid CID before calling the use case', async () => {
      const stub = sandbox.stub(uut.useCases.ipfs, 'downloadFile').resolves({
        filename: 'x.txt',
        readStream: {}
      })
      ctx.params = { cid: 'not-a-cid' }

      try {
        await uut.downloadFile(ctx)
        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 400)
        assert.include(err.message, 'Invalid CID')
        assert.isFalse(stub.called)
      }
    })

    it('should reject a path-traversal CID with 400', async () => {
      const stub = sandbox.stub(uut.useCases.ipfs, 'downloadFile').resolves({
        filename: 'x.txt',
        readStream: {}
      })
      ctx.params = { cid: '../../etc/passwd' }

      try {
        await uut.downloadFile(ctx)
        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 400)
        assert.isFalse(stub.called)
      }
    })

    it('should stream the body and set the attachment header', async () => {
      const readStream = { fake: 'stream' }
      const stub = sandbox.stub(uut.useCases.ipfs, 'downloadFile').resolves({
        filename: 'report.pdf',
        readStream
      })
      ctx.params = { cid: VALID_CID, name: 'report.pdf' }

      await uut.downloadFile(ctx)

      assert.isTrue(stub.calledOnceWith({ cid: VALID_CID, name: 'report.pdf' }))
      assert.strictEqual(ctx.body, readStream)
      assert.include(ctx.response.get('Content-Disposition'), 'report.pdf')
      assert.include(ctx.response.get('Content-Disposition'), 'attachment')
    })

    it('should propagate a 404 from the use case', async () => {
      const err404 = new Error('No file found for CID ' + VALID_CID)
      err404.status = 404
      sandbox.stub(uut.useCases.ipfs, 'downloadFile').rejects(err404)
      ctx.params = { cid: VALID_CID }

      try {
        await uut.downloadFile(ctx)
        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 404)
        assert.include(err.message, 'No file found for CID')
      }
    })

    it('should return 422 on an unhandled use case error', async () => {
      sandbox.stub(uut.useCases.ipfs, 'downloadFile').rejects(new Error('upstream exploded'))
      ctx.params = { cid: VALID_CID }

      try {
        await uut.downloadFile(ctx)
        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'upstream exploded')
      }
    })
  })
})
