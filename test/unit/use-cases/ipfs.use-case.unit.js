/*
Unit tests for the use-cases/ipfs-use-case.js  business logic library.

*/

// Public npm libraries
import fs from 'fs'
import os from 'os'
import path from 'path'
import { assert } from 'chai'
import sinon from 'sinon'
import { CID as Cid } from 'multiformats/cid'

// Local support libraries
import adapters from '../mocks/adapters/index.js'
import PSFFPPMock from '../mocks/psffpp-mock.js'
// Unit under test (uut)
import IpfsUseCase from '../../../src/use-cases/ipfs-use-cases.js'
import { createQuoteStore } from '../../../src/lib/x402/quote-store.js'
import {
  recordPaymentFacilitator,
  resetPaymentFacilitatorRegistry
} from '../../../src/lib/x402/facilitator-attribution.js'

// Fixtures for the BCH payment path (PS010 v2.0.0).
const PAYOUT_ADDRESS = 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr'
const OTHER_ADDRESS = 'bitcoincash:qzl0d3gcqeypv4cy7gh8rgdszxa9vvm2acv7fqtd00'
const CID = 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m'
const PAYMENT_TXID = 'be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c'
const PAYMENT_TX = {
  txid: PAYMENT_TXID,
  vout: [
    { value: 2000, scriptPubKey: { addresses: [PAYOUT_ADDRESS] } }
  ]
}

describe('#ipfs-use-case', () => {
  let uut
  let sandbox

  before(async () => {

  })

  beforeEach(() => {
    sandbox = sinon.createSandbox()
    adapters.localdb.X402Settlement._reset()
    uut = new IpfsUseCase({ adapters })
    uut.PSFFPP = PSFFPPMock.PSFFPPMock
    uut.requiredSatsBCH = PSFFPPMock.requiredSatsBCH
    uut.config.pinServiceUrl = 'https://pin.example.com'
    // Isolate the quote store per test (no cross-test quote leakage).
    uut.quoteStore = createQuoteStore()
  })

  afterEach(() => {
    sandbox.restore()
    resetPaymentFacilitatorRegistry()
  })

  describe('#constructor', () => {
    it('should throw an error if adapters are not passed in', () => {
      try {
        uut = new IpfsUseCase()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of adapters must be passed in when instantiating IPFS Use Cases library.'
        )
      }
    })
  })

  describe('#upload', () => {
    it('should upload a file', async () => {
      const fileMock = {
        originalFilename: 'test.txt',
        size: 100,
        filepath: 'test.txt'
      }
      sandbox.stub(uut.fs, 'createReadStream').returns('content')
      const result = await uut.upload({ file: fileMock })

      assert.isObject(result)
      assert.property(result, 'success')
      assert.property(result, 'cid')

      assert.equal(uut.cids.length, 1)
      assert.equal(uut.cids[0].cid, result.cid)
      assert.isString(uut.cids[0].timestamp)
    })

    it('should record the uploaded file size for the CID', async () => {
      const fileMock = {
        originalFilename: 'big.bin',
        size: 5000000,
        filepath: 'big.bin'
      }
      sandbox.stub(uut.fs, 'createReadStream').returns('content')
      const result = await uut.upload({ file: fileMock })

      assert.equal(uut.cidSizes.get(result.cid), 5000000)
    })

    it('should handle error if file size is too large', async () => {
      try {
        const fileMock = {
          originalFilename: 'test.txt',
          size: 100000000 + 1,
          filepath: 'test.txt'
        }
        await uut.upload({ file: fileMock })

        assert.fail('Unexpected code path')
      } catch (error) {
        assert.equal(error.message, 'File exceeds max file size of 100000000')
      }
    })
    it('should handle ipfs addFile error', async () => {
      try {
        sandbox.stub(uut.fs, 'createReadStream').returns('content')
        sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'addFile').throws(new Error('ipfs error'))
        const fileMock = {
          originalFilename: 'test.txt',
          size: 1000,
          filepath: 'test.txt'
        }
        await uut.upload({ file: fileMock })

        assert.fail('Unexpected code path')
      } catch (error) {
        assert.equal(error.message, 'ipfs error')
      }
    })
  })

  describe('#stat', () => {
    it('should get cid stats', async () => {
      const result = await uut.stat({ cid: 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m' })

      assert.isObject(result)
      assert.property(result, 'fileSize')
      assert.property(result, 'cid')
    })

    it('should return the size recorded at upload without calling ipfs.fs.stat', async () => {
      const uploadedCid = 'bafybeiajaoslkqayf4neju6tjywgmnsobdho5kfoerh6e3ry2jj46x64ce'
      const fsStat = sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'stat').rejects(new Error('block unreachable'))
      uut.cidSizes.set(uploadedCid, 5000000)

      const result = await uut.stat({ cid: uploadedCid })

      assert.equal(result.cid, uploadedCid)
      assert.equal(result.fileSize, 5000000)
      assert.isFalse(fsStat.called, 'stat() must not touch IPFS for a recorded CID')
    })

    it('should fall back to ipfs.fs.stat when the CID has no recorded size', async () => {
      const fsStat = sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'stat').resolves({
        cid: Cid.parse('bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m'),
        fileSize: 1234n
      })

      const result = await uut.stat({ cid: 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m' })

      assert.isTrue(fsStat.calledOnce)
      assert.equal(result.fileSize, 1234)
    })

    // Regression: @helia/unixfs stat() inspects multi-block unixfs 'file'
    // DAGs (files > ~1 chunk) via inspectDag(cid, blockstore) ->
    // blockstore.has(cid), and IdentityBlockstore.has() reads
    // key.multihash.code. A string CID there throws
    // "Cannot read properties of undefined (reading 'code')" (HTTP 422 on a
    // 5 MB pin attempt), so stat() must hand fs.stat() a CID object.
    it('should pass a CID object to fs.stat() when given a string CID', async () => {
      const statStub = sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'stat').resolves({
        cid: Cid.parse('bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m'),
        fileSize: 5000000n
      })

      const result = await uut.stat({ cid: 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m' })

      assert.isTrue(statStub.calledOnce)
      const passed = statStub.firstCall.args[0]
      assert.instanceOf(passed, Cid, 'fs.stat() must receive a CID object, not a string')
      assert.property(passed, 'multihash', 'CID object exposes .multihash')
      assert.equal(passed.toString(), 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m')
      assert.equal(result.fileSize, 5000000)
      assert.equal(result.cid, 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m')
    })

    it('should keep passing a CID object when given a CID object', async () => {
      const cidObj = Cid.parse('bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m')
      const statStub = sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'stat').resolves({
        cid: cidObj,
        fileSize: 100n
      })

      await uut.stat({ cid: cidObj })

      const passed = statStub.firstCall.args[0]
      assert.strictEqual(passed, cidObj)
      assert.property(passed, 'multihash')
    })

    it('should handle  ipfs error', async () => {
      try {
        sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'stat').throws(new Error('ipfs error'))
        await uut.stat({ cid: 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m' })

        assert.fail('Unexpected code path')
      } catch (error) {
        assert.equal(error.message, 'ipfs error')
      }
    })
  })
  describe('#clearStagedFiles', () => {
    it('should clear staged files', async () => {
      const spy = sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'rm').resolves()
      const aDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000) + 1

      uut.cids = [
        { cid: 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m', timestamp: aDayAgo },
        { cid: 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m', timestamp: new Date() }

      ]
      const result = await uut.clearStagedFiles()

      assert.isTrue(result)
      assert.isTrue(spy.called)
      const passed = spy.firstCall.args[0]
      assert.instanceOf(passed, Cid, 'fs.rm() must receive a CID object, not a string')
      assert.property(passed, 'multihash')
      assert.equal(uut.cids.length, 1)
    })

    it('should ignore ipfs rm() error', async () => {
      const spy = sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'rm').throws(new Error('ipfs error'))
      const aDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000) + 1
      uut.cids = [{ cid: 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m', timestamp: aDayAgo }]
      const result = await uut.clearStagedFiles()

      assert.isTrue(result)
      assert.isTrue(spy.called)
      assert.equal(uut.cids.length, 0, 'CID should be deleted even on ipfs rm error')
    })
  })

  describe('#staged size persistence', () => {
    let tmpDir
    let sizesFile

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipfs-file-stager-sizes-'))
      sizesFile = path.join(tmpDir, 'data', 'staged-sizes.json')
    })

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('persists the CID -> size map on upload and loads it on a fresh instance', async () => {
      const persisted = new IpfsUseCase({ adapters, stagedSizesFile: sizesFile })
      sandbox.stub(persisted.fs, 'createReadStream').returns('content')
      sandbox.stub(persisted.adapters.ipfs.ipfs.fs, 'addFile').resolves('bafybeitestcidone')

      const result = await persisted.upload({
        file: { originalFilename: 'big.bin', size: 5000000, filepath: 'big.bin' }
      })
      assert.equal(result.success, true)

      const raw = JSON.parse(fs.readFileSync(sizesFile, 'utf8'))
      assert.equal(raw.bafybeitestcidone.size, 5000000)
      assert.isNumber(raw.bafybeitestcidone.ts)

      const reloaded = new IpfsUseCase({ adapters, stagedSizesFile: sizesFile })
      assert.equal(reloaded.cidSizes.get('bafybeitestcidone'), 5000000)
    })

    it('serves stat() from the persisted size after a restart', async () => {
      const first = new IpfsUseCase({ adapters, stagedSizesFile: sizesFile })
      sandbox.stub(first.fs, 'createReadStream').returns('content')
      sandbox.stub(first.adapters.ipfs.ipfs.fs, 'addFile').resolves('bafybeitestcidtwo')
      await first.upload({
        file: { originalFilename: 'big.bin', size: 123456, filepath: 'big.bin' }
      })

      sandbox.restore()
      sandbox = sinon.createSandbox()

      const restarted = new IpfsUseCase({ adapters, stagedSizesFile: sizesFile })
      const fsStat = sandbox.stub(restarted.adapters.ipfs.ipfs.fs, 'stat').rejects(new Error('block unreachable'))

      const result = await restarted.stat({ cid: 'bafybeitestcidtwo' })

      assert.equal(result.cid, 'bafybeitestcidtwo')
      assert.equal(result.fileSize, 123456)
      assert.isFalse(fsStat.called, 'stat() must use the persisted size')
    })

    it('starts empty without throwing when the file is missing', () => {
      const uut2 = new IpfsUseCase({ adapters, stagedSizesFile: sizesFile })
      assert.equal(uut2.cidSizes.size, 0)
    })

    it('starts empty and warns when the file is corrupt', () => {
      fs.mkdirSync(path.dirname(sizesFile), { recursive: true })
      fs.writeFileSync(sizesFile, '{ not valid json', 'utf8')
      const warn = sandbox.stub(console, 'warn')

      const uut2 = new IpfsUseCase({ adapters, stagedSizesFile: sizesFile })

      assert.equal(uut2.cidSizes.size, 0)
      assert.isTrue(warn.called)
    })

    it('prunes entries older than 7 days on load', () => {
      const now = Date.now()
      const old = now - 8 * 24 * 60 * 60 * 1000
      fs.mkdirSync(path.dirname(sizesFile), { recursive: true })
      fs.writeFileSync(sizesFile, JSON.stringify({
        bafyold: { size: 100, ts: old },
        bafyfresh: { size: 200, ts: now - 1000 }
      }), 'utf8')

      const uut2 = new IpfsUseCase({ adapters, stagedSizesFile: sizesFile })

      assert.isFalse(uut2.cidSizes.has('bafyold'))
      assert.equal(uut2.cidSizes.get('bafyfresh'), 200)
    })

    it('prunes entries older than 7 days on save', async () => {
      let clock = 1000000000000
      const uut2 = new IpfsUseCase({
        adapters,
        stagedSizesFile: sizesFile,
        nowFn: () => clock
      })
      sandbox.stub(uut2.fs, 'createReadStream').returns('content')
      const addFile = sandbox.stub(uut2.adapters.ipfs.ipfs.fs, 'addFile')
      addFile.resolves('bafycidold')
      await uut2.upload({
        file: { originalFilename: 'old.bin', size: 100, filepath: 'old.bin' }
      })

      clock += 8 * 24 * 60 * 60 * 1000
      addFile.resolves('bafycidnew')
      await uut2.upload({
        file: { originalFilename: 'new.bin', size: 200, filepath: 'new.bin' }
      })

      const raw = JSON.parse(fs.readFileSync(sizesFile, 'utf8'))
      assert.isUndefined(raw.bafycidold)
      assert.equal(raw.bafycidnew.size, 200)
    })

    it('removes the persisted entry when clearStagedFiles() purges a CID', async () => {
      const first = new IpfsUseCase({ adapters, stagedSizesFile: sizesFile })
      sandbox.stub(first.fs, 'createReadStream').returns('content')
      sandbox.stub(first.adapters.ipfs.ipfs.fs, 'addFile').resolves('bafypurged')
      await first.upload({
        file: { originalFilename: 'old.bin', size: 500, filepath: 'old.bin' }
      })

      sandbox.stub(first.adapters.ipfs.ipfs.fs, 'rm').resolves()
      first.cids[0].timestamp = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
      await first.clearStagedFiles()

      const reloaded = new IpfsUseCase({ adapters, stagedSizesFile: sizesFile })
      assert.equal(reloaded.cidSizes.has('bafypurged'), false)
    })

    it('still uploads when the sizes file can not be written', async () => {
      // A path whose parent is a regular file can not be created/written.
      const blocker = path.join(tmpDir, 'blocker')
      fs.writeFileSync(blocker, 'not a directory')
      const unwritable = path.join(blocker, 'staged-sizes.json')
      const errStub = sandbox.stub(console, 'error')

      const uut2 = new IpfsUseCase({ adapters, stagedSizesFile: unwritable })
      sandbox.stub(uut2.fs, 'createReadStream').returns('content')
      sandbox.stub(uut2.adapters.ipfs.ipfs.fs, 'addFile').resolves('bafywritefail')

      const result = await uut2.upload({
        file: { originalFilename: 'ok.bin', size: 777, filepath: 'ok.bin' }
      })

      assert.equal(result.success, true)
      assert.equal(result.cid, 'bafywritefail')
      assert.equal(uut2.cidSizes.get('bafywritefail'), 777)
      assert.isTrue(errStub.called, 'persistence failure should be logged')
    })

    it('keeps unit-test use-cases in-memory by default', () => {
      assert.isNull(uut.cidSizesFile)
    })
  })

  describe('#_getPinServiceQuote', () => {
    it('should return the payout address and rate from the pin-service', async () => {
      uut.config.pinServiceUrl = 'https://pin.example.com'
      sandbox.stub(uut.axios, 'get').resolves({
        data: { address: PAYOUT_ADDRESS, satsPerMb: 2000 }
      })

      const result = await uut._getPinServiceQuote()

      assert.equal(result.address, PAYOUT_ADDRESS)
      assert.equal(result.satsPerMb, 2000)
    })

    it('should pass the configured quote timeout to axios.get', async () => {
      uut.config.pinServiceUrl = 'https://pin.example.com'
      const getStub = sandbox.stub(uut.axios, 'get').resolves({
        data: { address: PAYOUT_ADDRESS, satsPerMb: 2000 }
      })

      await uut._getPinServiceQuote()

      assert.isTrue(getStub.calledOnce)
      assert.equal(
        getStub.firstCall.args[0],
        'https://pin.example.com/ipfs/payment-address'
      )
      assert.deepEqual(getStub.firstCall.args[1], { timeout: 20000 })
    })

    it('should use the configured pinServiceQuoteTimeoutMs value', async () => {
      const savedTimeout = uut.config.pinServiceQuoteTimeoutMs
      uut.config.pinServiceQuoteTimeoutMs = 2500
      uut.config.pinServiceUrl = 'https://pin.example.com'
      const getStub = sandbox.stub(uut.axios, 'get').resolves({
        data: { address: PAYOUT_ADDRESS, satsPerMb: 2000 }
      })

      try {
        await uut._getPinServiceQuote()
      } finally {
        uut.config.pinServiceQuoteTimeoutMs = savedTimeout
      }

      assert.deepEqual(getStub.firstCall.args[1], { timeout: 2500 })
    })

    it('should fail fast with the URL and timeout message on an axios timeout', async () => {
      uut.config.pinServiceUrl = 'https://pin.example.com'
      const timeoutErr = new Error('timeout of 20000ms exceeded')
      timeoutErr.code = 'ECONNABORTED'
      sandbox.stub(uut.axios, 'get').rejects(timeoutErr)

      try {
        await uut._getPinServiceQuote()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Failed to get a pin price from https://pin.example.com/ipfs/payment-address')
        assert.include(err.message, 'timeout')
      }
    })

    it('should fail closed if the pin-service URL is not configured', async () => {
      try {
        uut.config.pinServiceUrl = ''

        await uut._getPinServiceQuote()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'PIN_SERVICE_URL is not configured')
      }
    })

    it('should fail closed if the pin-service can not be reached', async () => {
      try {
        uut.config.pinServiceUrl = 'https://pin.example.com'
        sandbox.stub(uut.axios, 'get').rejects(new Error('test error'))

        await uut._getPinServiceQuote()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Failed to get a pin price')
        assert.include(err.message, 'test error')
      }
    })

    it('should fail closed if no payout address is returned', async () => {
      try {
        uut.config.pinServiceUrl = 'https://pin.example.com'
        sandbox.stub(uut.axios, 'get').resolves({ data: { satsPerMb: 2000 } })

        await uut._getPinServiceQuote()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'did not return a payout address')
      }
    })

    it('should fail closed if no satsPerMb rate is returned', async () => {
      try {
        uut.config.pinServiceUrl = 'https://pin.example.com'
        sandbox.stub(uut.axios, 'get').resolves({ data: { address: PAYOUT_ADDRESS } })

        await uut._getPinServiceQuote()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'did not return a usable satsPerMb rate')
      }
    })

    it('should fail closed on a non-numeric satsPerMb rate', async () => {
      try {
        uut.config.pinServiceUrl = 'https://pin.example.com'
        sandbox.stub(uut.axios, 'get').resolves({ data: { address: PAYOUT_ADDRESS, satsPerMb: '2000' } })

        await uut._getPinServiceQuote()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'did not return a usable satsPerMb rate')
      }
    })
  })

  describe('#getPaymentAddr', () => {
    it('should quote the payout address and required sats', async () => {
      sandbox.stub(uut, 'getBchCost').resolves({
        address: PAYOUT_ADDRESS,
        satsRequired: 2000,
        bchCost: 0.00002
      })

      const result = await uut.getPaymentAddr({ sizeInMb: 1 })

      assert.equal(result.address, PAYOUT_ADDRESS)
      assert.equal(result.satsRequired, 2000)
      assert.equal(result.bchCost, 0.00002)
    })

    it('should not generate a key pair or store a payment record', async () => {
      sandbox.stub(uut, 'getBchCost').resolves({
        address: PAYOUT_ADDRESS,
        satsRequired: 2000,
        bchCost: 0.00002
      })

      const result = await uut.getPaymentAddr({ sizeInMb: 1 })

      // The response is a pure quote: it must not leak key material.
      assert.notProperty(result, 'wif')
      assert.notProperty(result, 'hdIndex')
    })

    it('should handle error', async () => {
      try {
        // Force an error
        sandbox.stub(uut, 'getBchCost').throws(new Error('uut error'))

        await uut.getPaymentAddr({ sizeInMb: 1 })

        assert.fail('Unexpected code path')
      } catch (error) {
        assert.equal(error.message, 'uut error')
      }
    })
  })

  describe('#getBchCost', () => {
    it('should quote the cost in sats for a 1 MB file', async () => {
      sandbox.stub(uut, '_getPinServiceQuote').resolves({ address: PAYOUT_ADDRESS, satsPerMb: 4000 })

      const result = await uut.getBchCost({ sizeInMb: 1 })

      assert.equal(result.address, PAYOUT_ADDRESS)
      assert.equal(result.satsRequired, 4000)
      assert.equal(result.bchCost, 0.00004)
    })

    it('should apply the flat 4,000-sat minimum payment to small files', async () => {
      sandbox.stub(uut, '_getPinServiceQuote').resolves({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })

      // 10 KB is below the floor: ceil(0.01 * 2000) = 20 sats, so the flat
      // 4,000-sat minimum payment dominates in requiredSatsBCH().
      const result = await uut.getBchCost({ sizeInMb: 0.01 })

      assert.equal(result.satsRequired, 4000)
    })

    it('should round the file size up to whole bytes', async () => {
      sandbox.stub(uut, '_getPinServiceQuote').resolves({ address: PAYOUT_ADDRESS, satsPerMb: 6000 })

      // 0.6666667 MB -> 666667 bytes -> ceil(666667 * 6000 / 1e6) = 4001 sats,
      // one sat above the flat 4,000-sat minimum payment.
      const result = await uut.getBchCost({ sizeInMb: 0.6666667 })

      assert.equal(result.satsRequired, 4001)
    })

    it('should fail closed if the quote can not be retrieved', async () => {
      try {
        sandbox.stub(uut, '_getPinServiceQuote').rejects(new Error('uut error'))

        await uut.getBchCost({ sizeInMb: 1 })

        assert.fail('Unexpected code path')
      } catch (error) {
        assert.equal(error.message, 'uut error')
      }
    })

    it('should fail closed if psffpp can not quote the fee schedule', async () => {
      try {
        sandbox.stub(uut, '_getPinServiceQuote').resolves({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })
        // Simulate a psffpp release that predates requiredSatsBCH().
        uut.requiredSatsBCH = undefined

        await uut.getBchCost({ sizeInMb: 1 })

        assert.fail('Unexpected code path')
      } catch (error) {
        assert.include(error.message, 'does not implement requiredSatsBCH()')
      }
    })

    it('should fail closed on a bad file size', async () => {
      try {
        await uut.getBchCost({ sizeInMb: '1' })

        assert.fail('Unexpected code path')
      } catch (error) {
        assert.include(error.message, 'sizeInMb must be a finite number')
      }
    })
  })

  describe('#_getPaymentTx', () => {
    it('should fetch the payment transaction', async () => {
      sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([PAYMENT_TX])

      const result = await uut._getPaymentTx({
        paymentTxid: PAYMENT_TXID,
        wallet: uut.adapters.wallet.bchWallet
      })

      assert.equal(result.txid, PAYMENT_TX.txid)
    })

    it('should throw if the payment TX can not be fetched', async () => {
      try {
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').rejects(new Error('test error'))

        await uut._getPaymentTx({
          paymentTxid: PAYMENT_TXID,
          wallet: uut.adapters.wallet.bchWallet
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, `Could not fetch payment TX ${PAYMENT_TXID}`)
      }
    })

    it('should throw if the payment TX is not found', async () => {
      try {
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([undefined])

        await uut._getPaymentTx({
          paymentTxid: PAYMENT_TXID,
          wallet: uut.adapters.wallet.bchWallet
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'was not found on the blockchain')
      }
    })
  })

  describe('#_satsPaidToAddress', () => {
    it('should sum the sats paid to an address in legacy format', () => {
      const legacyAddress = uut.adapters.wallet.bchWallet.bchjs.Address.toLegacyAddress(PAYOUT_ADDRESS)

      const result = uut._satsPaidToAddress({
        txData: {
          vout: [
            { value: 1000, scriptPubKey: { addresses: [legacyAddress] } },
            { value: 500, scriptPubKey: { address: PAYOUT_ADDRESS } },
            { value: 7000, scriptPubKey: { addresses: [OTHER_ADDRESS] } },
            { value: 0, scriptPubKey: { type: 'nulldata' } }
          ]
        },
        address: PAYOUT_ADDRESS
      })

      assert.equal(result, 1500)
    })

    it('should decode a script when the back end omits the address', () => {
      // scriptPubKey of PAYOUT_ADDRESS, in hex only (no decoded addresses).
      const scriptHex = '76a914efb0b43fb6c6afb927cdb90e98409acdec16e12f88ac'

      const result = uut._satsPaidToAddress({
        txData: { vout: [{ value: 2000, scriptPubKey: { hex: scriptHex } }] },
        address: PAYOUT_ADDRESS
      })

      assert.equal(result, 2000)
    })

    it('should return 0 if the address is not paid', () => {
      const result = uut._satsPaidToAddress({
        txData: { vout: [{ value: 1000, scriptPubKey: { addresses: [OTHER_ADDRESS] } }] },
        address: PAYOUT_ADDRESS
      })

      assert.equal(result, 0)
    })

    it('should throw on an unusable payout address', () => {
      try {
        uut._satsPaidToAddress({ txData: { vout: [] }, address: 'not-an-address' })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Unsupported address format')
      }
    })
  })

  describe('#createPinClaim', () => {
    // Default for these tests: the UTXO prefetch is unavailable (no network in
    // unit tests), so the claim falls back to the psffpp builder's own
    // initialize()/getUtxos() path. The prefetch path is covered in
    // '#createPinClaim (prefetched claim-builder UTXOs)' below.
    beforeEach(() => {
      sandbox.stub(uut, '_fetchFundingUtxos').rejects(new Error('UTXO fetch failed: no network in tests'))
    })

    it('should build a pin claim for a verified payment', async () => {
      sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([PAYMENT_TX])
      sandbox.stub(uut, '_getPinServiceQuote').resolves({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })

      const result = await uut.createPinClaim({
        cid: CID,
        filename: 'test.txt',
        paymentTxid: PAYMENT_TXID
      })

      assert.isTrue(result.success)
      assert.equal(result.paymentTxid, PAYMENT_TXID)
      assert.equal(result.claimTxid, 'fake-claim-txid')
    })

    it('should not sweep funds, burn PSF, or write a payment record', async () => {
      sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([PAYMENT_TX])
      sandbox.stub(uut, '_getPinServiceQuote').resolves({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })

      const sendTxSpy = sandbox.spy(uut.adapters.wallet.bchWallet.ar, 'sendTx')

      await uut.createPinClaim({
        cid: CID,
        filename: 'test.txt',
        paymentTxid: PAYMENT_TXID
      })

      assert.isFalse(sendTxSpy.called, 'No transaction other than the claim may be broadcast')
    })

    it('should throw if the payment does not pay the payout address', async () => {
      try {
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([
          { vout: [{ value: 2000, scriptPubKey: { addresses: [OTHER_ADDRESS] } }] }
        ])
        sandbox.stub(uut, '_getPinServiceQuote').resolves({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })

        await uut.createPinClaim({
          cid: CID,
          filename: 'test.txt',
          paymentTxid: PAYMENT_TXID
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'does not pay the payout address')
      }
    })

    it('should throw if the payment TX has not been seen yet', async () => {
      try {
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([])

        await uut.createPinClaim({
          cid: CID,
          filename: 'test.txt',
          paymentTxid: PAYMENT_TXID
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'was not found on the blockchain')
      }
    })

    it('should throw if the psffpp library can not build a BCH claim', async () => {
      try {
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([PAYMENT_TX])
        sandbox.stub(uut, '_getPinServiceQuote').resolves({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })

        // Simulate an older psffpp release, without createPinClaimBCH().
        uut.PSFFPP = class {}

        await uut.createPinClaim({
          cid: CID,
          filename: 'test.txt',
          paymentTxid: PAYMENT_TXID
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'does not implement createPinClaimBCH()')
      }
    })

    it('should throw if paymentTxid is not included', async () => {
      try {
        await uut.createPinClaim({ cid: CID, filename: 'test.txt' })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'paymentTxid required to create a pin claim.')
      }
    })

    it('should throw if cid is not included', async () => {
      try {
        await uut.createPinClaim({ filename: 'test.txt', paymentTxid: PAYMENT_TXID })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'cid required to create a pin claim.')
      }
    })

    it('should throw if filename is not included', async () => {
      try {
        await uut.createPinClaim({ cid: CID, paymentTxid: PAYMENT_TXID })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'filename required to create a pin claim.')
      }
    })
  })

  describe('#createPinClaim (prefetched claim-builder UTXOs)', () => {
    // The mock wallet's walletInfo.address — the WALLET's own address.
    const WALLET_ADDRESS = OTHER_ADDRESS
    const CLAIM_UTXOS = [
      { tx_hash: 'cd'.repeat(32), tx_pos: 0, value: 50000, height: 800000 },
      { tx_hash: 'ef'.repeat(32), tx_pos: 1, value: 9000, height: 800001 }
    ]

    // Stand-in for the psffpp claim builder: mirrors the real library, which
    // calls wallet.initialize() and then wallet.getUtxos().bchUtxos.
    function makeClaimBuilder (onRun) {
      return class {
        constructor ({ wallet }) {
          this.wallet = wallet
        }

        async createPinClaimBCH (inObj) {
          await this.wallet.initialize()
          const utxos = await this.wallet.getUtxos()
          return onRun({ wallet: this.wallet, inObj, utxos })
        }
      }
    }

    function deferred () {
      let release
      const promise = new Promise(resolve => { release = resolve })
      return { promise, resolve: release }
    }

    beforeEach(() => {
      sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([PAYMENT_TX])
      sandbox.stub(uut, '_getPinServiceQuote').resolves({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })
    })

    it('should prefetch UTXOs once and make the claim builder use them', async () => {
      const wallet = uut.adapters.wallet.bchWallet
      // Real wallet methods must never be reached while the prefetched snapshot
      // is in play: the builder must see the no-op initialize() and the
      // getUtxos() override instead.
      const initializeStub = sandbox.stub(wallet, 'initialize')
        .rejects(new Error('real wallet.initialize must not be called'))
      const getUtxosStub = sandbox.stub(wallet, 'getUtxos')
        .rejects(new Error('real wallet.getUtxos must not be called'))
      const fetchStub = sandbox.stub(uut, '_fetchFundingUtxos')
        .resolves(CLAIM_UTXOS.map(u => ({ ...u })))

      let observed
      uut.PSFFPP = makeClaimBuilder(({ wallet: w, inObj, utxos }) => {
        observed = {
          utxos,
          store: w.utxos.utxoStore.bchUtxos,
          paymentTxid: inObj.paymentTxid
        }
        return { paymentTxid: inObj.paymentTxid, claimTxid: 'prefetched-claim-txid' }
      })

      const result = await uut.createPinClaim({
        cid: CID,
        filename: 'test.txt',
        paymentTxid: PAYMENT_TXID
      })

      assert.isTrue(result.success)
      assert.equal(result.claimTxid, 'prefetched-claim-txid')
      assert.equal(fetchStub.callCount, 1, 'UTXOs must be prefetched exactly once')
      assert.equal(fetchStub.firstCall.args[0], WALLET_ADDRESS)
      assert.notEqual(fetchStub.firstCall.args[0], PAYOUT_ADDRESS)
      assert.isFalse(initializeStub.called, 'wallet.initialize must not be called for real')
      assert.isFalse(getUtxosStub.called, 'wallet.getUtxos must not be called for real')
      assert.deepEqual(observed.utxos, { bchUtxos: CLAIM_UTXOS })
      assert.deepEqual(observed.store, CLAIM_UTXOS)
      assert.equal(observed.paymentTxid, PAYMENT_TXID)

      // The real wallet methods are restored after the claim.
      assert.strictEqual(wallet.initialize, initializeStub)
      assert.strictEqual(wallet.getUtxos, getUtxosStub)
    })

    it('should restore wallet.initialize/getUtxos when the claim builder throws', async () => {
      const wallet = uut.adapters.wallet.bchWallet
      const initializeStub = sandbox.stub(wallet, 'initialize')
        .rejects(new Error('real wallet.initialize must not be called'))
      const getUtxosStub = sandbox.stub(wallet, 'getUtxos')
        .rejects(new Error('real wallet.getUtxos must not be called'))
      sandbox.stub(uut, '_fetchFundingUtxos').resolves(CLAIM_UTXOS.map(u => ({ ...u })))
      uut.PSFFPP = makeClaimBuilder(() => {
        throw new Error('claim builder exploded')
      })

      try {
        await uut.createPinClaim({
          cid: CID,
          filename: 'test.txt',
          paymentTxid: PAYMENT_TXID
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'claim builder exploded')
      }

      assert.strictEqual(wallet.initialize, initializeStub)
      assert.strictEqual(wallet.getUtxos, getUtxosStub)
      assert.isFalse(initializeStub.called)
      assert.isFalse(getUtxosStub.called)
    })

    it('should fall back to the builder wallet calls when the UTXO prefetch throws', async () => {
      const wallet = uut.adapters.wallet.bchWallet
      const initializeStub = sandbox.stub(wallet, 'initialize').resolves()
      const builderUtxos = [
        { tx_hash: '11'.repeat(32), tx_pos: 0, value: 7000, height: 800000 }
      ]
      const getUtxosStub = sandbox.stub(wallet, 'getUtxos').resolves({ bchUtxos: builderUtxos })
      sandbox.stub(uut, '_fetchFundingUtxos')
        .rejects(new Error('UTXO fetch failed: all sources down'))

      let observed
      uut.PSFFPP = makeClaimBuilder(({ inObj, utxos }) => {
        observed = utxos
        return { paymentTxid: inObj.paymentTxid, claimTxid: 'fallback-claim-txid' }
      })

      const result = await uut.createPinClaim({
        cid: CID,
        filename: 'test.txt',
        paymentTxid: PAYMENT_TXID
      })

      assert.isTrue(result.success)
      assert.equal(result.claimTxid, 'fallback-claim-txid')
      assert.isTrue(initializeStub.calledOnce, 'builder must initialize the wallet itself')
      assert.isTrue(getUtxosStub.calledOnce, 'builder must fetch UTXOs itself')
      assert.deepEqual(observed, { bchUtxos: builderUtxos })
      assert.strictEqual(wallet.initialize, initializeStub)
      assert.strictEqual(wallet.getUtxos, getUtxosStub)
    })

    it('should fall back to the builder wallet calls when the UTXO prefetch is empty', async () => {
      const wallet = uut.adapters.wallet.bchWallet
      const initializeStub = sandbox.stub(wallet, 'initialize').resolves()
      const builderUtxos = [
        { tx_hash: '22'.repeat(32), tx_pos: 0, value: 8000, height: 800000 }
      ]
      const getUtxosStub = sandbox.stub(wallet, 'getUtxos').resolves({ bchUtxos: builderUtxos })
      sandbox.stub(uut, '_fetchFundingUtxos').resolves([])

      let observed
      uut.PSFFPP = makeClaimBuilder(({ inObj, utxos }) => {
        observed = utxos
        return { paymentTxid: inObj.paymentTxid, claimTxid: 'empty-prefetch-claim-txid' }
      })

      const result = await uut.createPinClaim({
        cid: CID,
        filename: 'test.txt',
        paymentTxid: PAYMENT_TXID
      })

      assert.equal(result.claimTxid, 'empty-prefetch-claim-txid')
      assert.isTrue(initializeStub.calledOnce)
      assert.isTrue(getUtxosStub.calledOnce)
      assert.deepEqual(observed, { bchUtxos: builderUtxos })
    })

    it('should serialize concurrent claims for the same wallet (no override cross-talk)', async () => {
      const wallet = uut.adapters.wallet.bchWallet
      const initializeStub = sandbox.stub(wallet, 'initialize')
        .rejects(new Error('real wallet.initialize must not be called'))
      const getUtxosStub = sandbox.stub(wallet, 'getUtxos')
        .rejects(new Error('real wallet.getUtxos must not be called'))

      const utxoA = [{ tx_hash: 'a1'.repeat(32), tx_pos: 0, value: 10000, height: 800000 }]
      const utxoB = [{ tx_hash: 'b2'.repeat(32), tx_pos: 0, value: 20000, height: 800001 }]
      const fetchStub = sandbox.stub(uut, '_fetchFundingUtxos')
      fetchStub.onCall(0).resolves(utxoA)
      fetchStub.onCall(1).resolves(utxoB)

      const claim1Entered = deferred()
      const releaseClaim1 = deferred()
      const events = []
      const observedBySeq = {}
      let claimSeq = 0

      uut.PSFFPP = class {
        constructor ({ wallet }) {
          this.wallet = wallet
        }

        async createPinClaimBCH (inObj) {
          const seq = ++claimSeq
          events.push(`enter:${seq}`)
          const utxos = await this.wallet.getUtxos()
          if (seq === 1) {
            claim1Entered.resolve()
            await releaseClaim1.promise
            // Claim 2 is already waiting: claim 1's override must still return
            // its OWN snapshot, not claim 2's.
            observedBySeq[seq] = Object.assign({}, utxos, {
              after: await this.wallet.getUtxos()
            })
          } else {
            observedBySeq[seq] = utxos
          }
          events.push(`exit:${seq}`)
          return { paymentTxid: inObj.paymentTxid, claimTxid: `claim-${seq}` }
        }
      }

      const claim1Promise = uut.createPinClaim({
        cid: CID,
        filename: 'a.txt',
        paymentTxid: PAYMENT_TXID
      })
      await claim1Entered.promise

      // A second claim for the same wallet arrives while the first claim's
      // overrides are active.
      const claim2Promise = uut.createPinClaim({
        cid: CID,
        filename: 'b.txt',
        paymentTxid: PAYMENT_TXID
      })

      // Give claim 2 a chance to (incorrectly) start its prefetch or enter the
      // builder while claim 1 still holds the wallet overrides.
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))

      assert.equal(fetchStub.callCount, 1, 'second claim must wait on the per-wallet lock')
      assert.deepEqual(events, ['enter:1'], 'second claim must not enter the builder yet')

      releaseClaim1.resolve()
      const [result1, result2] = await Promise.all([claim1Promise, claim2Promise])

      assert.equal(result1.claimTxid, 'claim-1')
      assert.equal(result2.claimTxid, 'claim-2')
      assert.deepEqual(events, ['enter:1', 'exit:1', 'enter:2', 'exit:2'])
      assert.equal(fetchStub.callCount, 2)
      assert.deepEqual(observedBySeq[1].bchUtxos, utxoA)
      assert.deepEqual(observedBySeq[1].after.bchUtxos, utxoA, 'claim 2 must not clobber claim 1\'s snapshot')
      assert.deepEqual(observedBySeq[2].bchUtxos, utxoB)
      assert.isFalse(initializeStub.called)
      assert.isFalse(getUtxosStub.called)
      assert.strictEqual(wallet.initialize, initializeStub)
      assert.strictEqual(wallet.getUtxos, getUtxosStub)
    })
  })

  describe('#_getPinRecord + #checkAlreadyPinned', () => {
    const CLAIM_TXID = 'ab'.repeat(32)
    const pinnedRecord = {
      cid: CID,
      claimTxid: CLAIM_TXID,
      proofOfBurnTxid: PAYMENT_TXID,
      dataPinned: true,
      validClaim: true
    }

    it('should read the pin record from the pin-service pin-status endpoint', async () => {
      const getStub = sandbox.stub(uut.axios, 'get').resolves({ data: pinnedRecord })

      const result = await uut._getPinRecord(CID)

      assert.deepEqual(result, pinnedRecord)
      assert.isTrue(getStub.calledOnce)
      assert.equal(getStub.firstCall.args[0], `https://pin.example.com/ipfs/pin-status/${CID}`)
    })

    it('should return null when the pin-service reports no record (404)', async () => {
      const err = new Error('Request failed with status code 404')
      err.response = { status: 404 }
      sandbox.stub(uut.axios, 'get').rejects(err)

      const result = await uut._getPinRecord(CID)

      assert.isNull(result)
    })

    it('should fail open (null) when the pin-status lookup errors', async () => {
      sandbox.stub(uut.axios, 'get').rejects(new Error('ECONNREFUSED'))

      const result = await uut._getPinRecord(CID)

      assert.isNull(result)
    })

    it('should return null when pinServiceUrl is not configured', async () => {
      const orig = uut.config.pinServiceUrl
      uut.config.pinServiceUrl = ''
      try {
        const result = await uut._getPinRecord(CID)
        assert.isNull(result)
      } finally {
        uut.config.pinServiceUrl = orig
      }
    })

    it('should report alreadyPinned for a pinned record with both txids', async () => {
      sandbox.stub(uut, '_getPinRecord').resolves(pinnedRecord)

      const result = await uut.checkAlreadyPinned({ cid: CID })

      assert.deepEqual(result, {
        alreadyPinned: true,
        cid: CID,
        claimTxid: CLAIM_TXID,
        proofOfBurnTxid: PAYMENT_TXID,
        dataPinned: true
      })
    })

    it('should return null when there is no pin record', async () => {
      sandbox.stub(uut, '_getPinRecord').resolves(null)
      assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
    })

    it('should return null for a rejected claim (validClaim false)', async () => {
      sandbox.stub(uut, '_getPinRecord').resolves({ ...pinnedRecord, validClaim: false })
      assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
    })

    it('should return null when the claim is unvalidated (validClaim null/absent)', async () => {
      sandbox.stub(uut, '_getPinRecord').resolves({ ...pinnedRecord, validClaim: null })
      assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
      uut._getPinRecord.resolves({ ...pinnedRecord, validClaim: undefined })
      assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
    })

    it('should return null when the data is not pinned yet', async () => {
      sandbox.stub(uut, '_getPinRecord').resolves({ ...pinnedRecord, dataPinned: false })
      assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
    })

    it('should return null when either txid is missing', async () => {
      sandbox.stub(uut, '_getPinRecord').resolves({ ...pinnedRecord, claimTxid: '' })
      assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
      uut._getPinRecord.resolves({ ...pinnedRecord, proofOfBurnTxid: undefined })
      assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
    })

    it('should return null when the record belongs to a different CID', async () => {
      sandbox.stub(uut, '_getPinRecord').resolves({ ...pinnedRecord, cid: 'bafyother' })
      assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
    })

    it('should fail open (null) if the lookup throws', async () => {
      sandbox.stub(uut, '_getPinRecord').rejects(new Error('boom'))
      assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
    })

    describe('pending-claim dedupe (broadcast-but-not-confirmed window)', () => {
      const LEDGER_REF = 'pending-claim-ref-1'
      const LEDGER_PAYMENT_TXID = 'cd'.repeat(32)
      const Model = adapters.localdb.X402Settlement

      async function seedSettledClaim (overrides = {}) {
        const data = {
          reference: LEDGER_REF,
          status: 'settled',
          consumed: true,
          cid: CID,
          claimTxid: CLAIM_TXID,
          paymentTxid: LEDGER_PAYMENT_TXID,
          settledAt: new Date(),
          ...overrides
        }
        await Model.create(data)
        return Model.records.get(data.reference)
      }

      it('should report claimPending when pin-status is 404 and the ledger has a recent settled claim', async () => {
        sandbox.stub(uut, '_getPinRecord').resolves(null)
        await seedSettledClaim()

        const result = await uut.checkAlreadyPinned({ cid: CID })

        assert.deepEqual(result, {
          alreadyPinned: false,
          claimPending: true,
          cid: CID,
          claimTxid: CLAIM_TXID,
          paymentTxid: LEDGER_PAYMENT_TXID
        })
      })

      it('should report claimPending while pin-status still reports a pending (unvalidated) claim', async () => {
        sandbox.stub(uut, '_getPinRecord').resolves({
          ...pinnedRecord,
          dataPinned: false,
          validClaim: null
        })
        await seedSettledClaim()

        const result = await uut.checkAlreadyPinned({ cid: CID })

        assert.isFalse(result.alreadyPinned)
        assert.isTrue(result.claimPending)
        assert.equal(result.claimTxid, CLAIM_TXID)
      })

      it('should keep returning the confirmed alreadyPinned result when both paths match', async () => {
        sandbox.stub(uut, '_getPinRecord').resolves(pinnedRecord)
        await seedSettledClaim()

        const result = await uut.checkAlreadyPinned({ cid: CID })

        assert.deepEqual(result, {
          alreadyPinned: true,
          cid: CID,
          claimTxid: CLAIM_TXID,
          proofOfBurnTxid: PAYMENT_TXID,
          dataPinned: true
        })
      })

      it('should return null when there is no pin record and no ledger record', async () => {
        sandbox.stub(uut, '_getPinRecord').resolves(null)
        assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
      })

      it('should ignore a ledger claim older than the dedupe TTL', async () => {
        sandbox.stub(uut, '_getPinRecord').resolves(null)
        await seedSettledClaim({
          settledAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
          consumedAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
          createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000)
        })

        assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
      })

      it('should honor config.x402.pendingClaimDedupeTtlMs over the default window', async () => {
        sandbox.stub(uut, '_getPinRecord').resolves(null)
        await seedSettledClaim({ settledAt: new Date(Date.now() - 5000) })
        const origX402 = { ...uut.config.x402 }
        try {
          uut.config.x402 = { ...origX402, pendingClaimDedupeTtlMs: 1000 }
          assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))

          uut.config.x402 = { ...origX402, pendingClaimDedupeTtlMs: 60000 }
          const result = await uut.checkAlreadyPinned({ cid: CID })
          assert.isTrue(result.claimPending)
        } finally {
          uut.config.x402 = origX402
        }
      })

      it('should ignore a settled ledger record without a claimTxid', async () => {
        sandbox.stub(uut, '_getPinRecord').resolves(null)
        await seedSettledClaim({ claimTxid: null })

        assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
      })

      it('should ignore a pre-broadcast failed ledger record even if it has a claimTxid', async () => {
        sandbox.stub(uut, '_getPinRecord').resolves(null)
        // Pre-broadcast failure: unconsumed, failurePhase 'fund' (never
        // claim-phase), so it must not trigger claimPending dedupe.
        await seedSettledClaim({ status: 'failed', consumed: false, failurePhase: 'fund' })

        assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
      })

      it('should ignore a ledger record for a different CID', async () => {
        sandbox.stub(uut, '_getPinRecord').resolves(null)
        sandbox.stub(uut.settlementLedger, 'findByCid').resolves([
          {
            status: 'settled',
            cid: 'bafyother',
            claimTxid: CLAIM_TXID,
            settledAt: new Date()
          }
        ])

        assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
      })

      it('should fail open (null) when the ledger lookup throws', async () => {
        sandbox.stub(uut, '_getPinRecord').resolves(null)
        sandbox.stub(uut.settlementLedger, 'findByCid').rejects(new Error('ledger down'))

        assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
      })

      it('should report claimPending (with paymentTxid, no claimTxid) for a claim_pending record within TTL', async () => {
        sandbox.stub(uut, '_getPinRecord').resolves(null)
        await uut.settlementLedger.reservePayment({ reference: 'pending-ref-1', cid: CID, filename: 'test.txt' })
        await uut.settlementLedger.markClaimPending({
          reference: 'pending-ref-1',
          paymentTxid: LEDGER_PAYMENT_TXID,
          cid: CID,
          filename: 'test.txt'
        })

        const result = await uut.checkAlreadyPinned({ cid: CID })

        assert.deepEqual(result, {
          alreadyPinned: false,
          claimPending: true,
          cid: CID,
          paymentTxid: LEDGER_PAYMENT_TXID
        })
        assert.notProperty(result, 'claimTxid')
      })

      it('should ignore a claim_pending record older than the dedupe TTL', async () => {
        sandbox.stub(uut, '_getPinRecord').resolves(null)
        const old = new Date(Date.now() - 3 * 60 * 60 * 1000)
        await Model.create({
          reference: 'pending-old-ref',
          status: 'claim_pending',
          consumed: true,
          cid: CID,
          paymentTxid: LEDGER_PAYMENT_TXID,
          claimPendingAt: old,
          createdAt: old,
          updatedAt: old
        })

        assert.isNull(await uut.checkAlreadyPinned({ cid: CID }))
      })

      it('should report claimPending + claimFailed for a claim-phase failed record within TTL', async () => {
        sandbox.stub(uut, '_getPinRecord').resolves(null)
        await uut.settlementLedger.reservePayment({ reference: 'claim-failed-ref', cid: CID, filename: 'test.txt' })
        await uut.settlementLedger.markClaimPending({
          reference: 'claim-failed-ref',
          paymentTxid: LEDGER_PAYMENT_TXID,
          cid: CID,
          filename: 'test.txt'
        })
        await uut.settlementLedger.markClaimFailed({
          reference: 'claim-failed-ref',
          paymentTxid: LEDGER_PAYMENT_TXID,
          error: new Error('claim exhausted')
        })

        const result = await uut.checkAlreadyPinned({ cid: CID })

        assert.deepEqual(result, {
          alreadyPinned: false,
          claimPending: true,
          cid: CID,
          paymentTxid: LEDGER_PAYMENT_TXID,
          claimFailed: true
        })
        assert.notProperty(result, 'claimTxid')
      })
    })
  })

  describe('#getClaimStatus', () => {
    const PID = 'bafybeigetclaimstatuspendingcid' + 'a'.repeat(10)

    it('should return pending for a claim_pending record', async () => {
      await uut.settlementLedger.reservePayment({ reference: 'status-pending', cid: PID, filename: 'test.txt' })
      await uut.settlementLedger.markClaimPending({
        reference: 'status-pending',
        paymentTxid: PAYMENT_TXID,
        cid: PID,
        filename: 'test.txt'
      })

      const result = await uut.getClaimStatus({ cid: PID })
      assert.deepEqual(result, { status: 'pending', cid: PID, paymentTxid: PAYMENT_TXID })
    })

    it('should return settled with claimTxid for a settled record', async () => {
      const claimTxid = 'ab'.repeat(32)
      await uut.settlementLedger.reservePayment({ reference: 'status-settled', cid: PID, filename: 'test.txt' })
      await uut.settlementLedger.markSettled({
        reference: 'status-settled',
        paymentTxid: PAYMENT_TXID,
        claimTxid,
        cid: PID,
        filename: 'test.txt'
      })

      const result = await uut.getClaimStatus({ cid: PID })
      assert.deepEqual(result, { status: 'settled', cid: PID, paymentTxid: PAYMENT_TXID, claimTxid })
    })

    it('should return failed with the error message for a claim-phase failed record', async () => {
      await uut.settlementLedger.reservePayment({ reference: 'status-failed', cid: PID, filename: 'test.txt' })
      await uut.settlementLedger.markClaimPending({
        reference: 'status-failed',
        paymentTxid: PAYMENT_TXID,
        cid: PID,
        filename: 'test.txt'
      })
      await uut.settlementLedger.markClaimFailed({
        reference: 'status-failed',
        paymentTxid: PAYMENT_TXID,
        error: new Error('claim exhausted')
      })

      const result = await uut.getClaimStatus({ cid: PID })
      assert.equal(result.status, 'failed')
      assert.equal(result.cid, PID)
      assert.equal(result.paymentTxid, PAYMENT_TXID)
      assert.include(result.error, 'claim exhausted')
    })

    it('should return null when there is no funded claim record (404)', async () => {
      assert.isNull(await uut.getClaimStatus({ cid: CID }))
    })

    it('should return null for a verify record without a paymentTxid (pre-broadcast)', async () => {
      await uut.settlementLedger.reservePayment({ reference: 'status-verify-only', cid: PID, filename: 'test.txt' })
      assert.isNull(await uut.getClaimStatus({ cid: PID }))
    })
  })

  describe('#getPinByPayment', () => {
    const CLAIM_TXID = 'ab'.repeat(32)
    const RECORD_TIME = 1796338944000
    const NOW_SEC = Math.floor(Date.now() / 1000)

    // The projected single-pin document the pin-service sibling route returns.
    const pinServiceDoc = {
      schemaVersion: 1,
      success: true,
      paymentTxid: PAYMENT_TXID,
      proofOfBurnTxid: PAYMENT_TXID,
      cid: CID,
      filename: 'test.txt',
      claimTxid: CLAIM_TXID,
      pinStatus: 'pinned',
      validClaim: true,
      dataPinned: true,
      pinned: true,
      satsPaid: 4000,
      paid: 4000,
      payoutAddress: PAYOUT_ADDRESS,
      paymentKind: 'bch-payment',
      recordTime: RECORD_TIME,
      recordedAt: new Date(RECORD_TIME).toISOString()
    }

    // Raw pin-service pin-status record (includes internal fields that must
    // never leak into the public document).
    const rawPinRecord = {
      proofOfBurnTxid: PAYMENT_TXID,
      cid: CID,
      filename: 'test.txt',
      claimTxid: CLAIM_TXID,
      pobTxDetails: { big: 'raw payment tx' },
      claimTxDetails: { big: 'raw claim tx' },
      paymentKind: 'bch-payment',
      satsPaid: 4000,
      payoutAddress: PAYOUT_ADDRESS,
      validClaim: true,
      dataPinned: true,
      recordTime: RECORD_TIME,
      downloadTries: 0,
      nextRetryAt: 0,
      claimTxids: [],
      pobTxids: [],
      tokensBurned: 0
    }

    const CONFIRMED_TX = {
      txid: PAYMENT_TXID,
      confirmations: 12,
      height: 980165,
      time: NOW_SEC - 3600
    }

    // A payment observed ~3 seconds ago, still unconfirmed (mempool).
    const FRESH_TX = {
      txid: PAYMENT_TXID,
      confirmations: 0,
      time: NOW_SEC - 3
    }

    function httpError (status) {
      const err = new Error(`Request failed with status code ${status}`)
      err.response = { status }
      return err
    }

    // Stub the pin-service REST calls: /ipfs/pin-by-payment/:txid and
    // /ipfs/pin-status/:cid.
    function stubPinService (opts = {}) {
      const {
        byPayment = null,
        byPaymentStatus = 200,
        pinStatusByCid = {},
        pinStatusStatus = 200
      } = opts

      return sandbox.stub(uut.axios, 'get').callsFake(async (url) => {
        if (url.includes('/ipfs/pin-by-payment/')) {
          if (byPaymentStatus !== 200) throw httpError(byPaymentStatus)
          return { data: byPayment }
        }
        if (url.includes('/ipfs/pin-status/')) {
          if (pinStatusStatus !== 200) throw httpError(pinStatusStatus)
          const cid = decodeURIComponent(url.split('/ipfs/pin-status/')[1])
          return { data: pinStatusByCid[cid] || null }
        }
        throw new Error(`unexpected axios url in test: ${url}`)
      })
    }

    describe('txid validation (422)', () => {
      const badTxids = [
        undefined,
        '',
        '   ',
        'not-a-txid',
        'ab'.repeat(31), // 62 chars
        'ab'.repeat(33), // 66 chars
        'zz'.repeat(32), // non-hex
        `0x${PAYMENT_TXID}` // 0x-prefixed is not 64 hex chars
      ]

      for (const bad of badTxids) {
        it(`should reject ${JSON.stringify(bad)} with 422`, async () => {
          try {
            await uut.getPinByPayment({ txid: bad })
            assert.fail('Unexpected code path')
          } catch (err) {
            assert.equal(err.status, 422)
            assert.include(err.message, 'txid')
          }
        })
      }

      it('should not call the chain or pin-service for a malformed txid', async () => {
        const getTxStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData')
        const getStub = sandbox.stub(uut.axios, 'get')

        try {
          await uut.getPinByPayment({ txid: 'nope' })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 422)
        }

        assert.isFalse(getTxStub.called)
        assert.isFalse(getStub.called)
      })
    })

    describe('claim-backed 200 (payment + pins array)', () => {
      it('should return the payment and the pins array backed by the txid', async () => {
        stubPinService({ byPayment: pinServiceDoc })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([CONFIRMED_TX])

        const result = await uut.getPinByPayment({ txid: PAYMENT_TXID })

        assert.equal(result.schemaVersion, 1)
        assert.isTrue(result.success)

        assert.equal(result.payment.paymentTxid, PAYMENT_TXID)
        assert.equal(result.payment.proofOfBurnTxid, PAYMENT_TXID)
        assert.equal(result.payment.rail, 'bch')
        assert.equal(result.payment.asset, 'BCH')
        assert.equal(result.payment.satsPaid, 4000)
        assert.equal(result.payment.paid, 4000)
        assert.equal(result.payment.amount, 4000)
        assert.equal(result.payment.payoutAddress, PAYOUT_ADDRESS)
        assert.equal(result.payment.paymentKind, 'bch-payment')
        assert.isTrue(result.payment.confirmed)
        assert.equal(result.payment.blockHeight, 980165)
        assert.equal(result.payment.recordTime, RECORD_TIME)
        assert.equal(result.payment.recordedAt, new Date(RECORD_TIME).toISOString())

        assert.isArray(result.pins)
        assert.lengthOf(result.pins, 1)
        const pin = result.pins[0]
        assert.equal(pin.cid, CID)
        assert.equal(pin.filename, 'test.txt')
        assert.equal(pin.claimTxid, CLAIM_TXID)
        assert.equal(pin.pinStatus, 'pinned')
        assert.isTrue(pin.validClaim)
        assert.isTrue(pin.dataPinned)
        assert.isTrue(pin.pinned)
        assert.equal(pin.satsPaid, 4000)
        assert.equal(pin.paid, 4000)
      })

      it('should be idempotent: repeated GETs return the same 200 document', async () => {
        stubPinService({ byPayment: pinServiceDoc })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([CONFIRMED_TX])

        const first = await uut.getPinByPayment({ txid: PAYMENT_TXID })
        const second = await uut.getPinByPayment({ txid: PAYMENT_TXID })

        assert.deepEqual(second, first)
      })

      it('should normalize an uppercase / whitespace-padded txid before lookup', async () => {
        stubPinService({ byPayment: pinServiceDoc })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([CONFIRMED_TX])

        const result = await uut.getPinByPayment({ txid: `  ${PAYMENT_TXID.toUpperCase()}  ` })

        assert.equal(result.payment.paymentTxid, PAYMENT_TXID)
        assert.lengthOf(result.pins, 1)
      })

      it('should still answer 200 from the pin record when the chain lookup is unavailable', async () => {
        stubPinService({ byPayment: pinServiceDoc })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').rejects(new Error('indexer down'))

        const result = await uut.getPinByPayment({ txid: PAYMENT_TXID })

        assert.lengthOf(result.pins, 1)
        assert.isTrue(result.payment.confirmed, 'a validated pin implies the payment is on chain')
      })

      it('should return multiple pins when one payment backs multiple CIDs (F9)', async () => {
        const cidB = 'bafybeigetpinbypaymentmultipinbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
        const ledgerCidA = 'bafybeigetpinbypaymentledgeraaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        const ledgerCidB = 'bafybeigetpinbypaymentledgerbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

        // Provider returns one pin; the ledger adds two more CIDs for the same
        // payment txid, read through pin-status.
        stubPinService({
          byPayment: { ...pinServiceDoc, cid: cidB },
          pinStatusByCid: {
            [ledgerCidA]: { ...rawPinRecord, cid: ledgerCidA, claimTxid: 'aa'.repeat(32) },
            [ledgerCidB]: { ...rawPinRecord, cid: ledgerCidB, claimTxid: 'cc'.repeat(32) }
          }
        })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([CONFIRMED_TX])

        await uut.settlementLedger.markSettled({
          reference: 'multi-pin-a',
          paymentTxid: PAYMENT_TXID,
          claimTxid: 'aa'.repeat(32),
          cid: ledgerCidA,
          filename: 'a.txt'
        })
        await uut.settlementLedger.markSettled({
          reference: 'multi-pin-b',
          paymentTxid: PAYMENT_TXID,
          claimTxid: 'cc'.repeat(32),
          cid: ledgerCidB,
          filename: 'b.txt'
        })

        const result = await uut.getPinByPayment({ txid: PAYMENT_TXID })

        assert.lengthOf(result.pins, 3)
        const cids = result.pins.map(p => p.cid)
        assert.includeMembers(cids, [cidB, ledgerCidA, ledgerCidB])
      })

      it('should accept a pins array from the pin-service provider', async () => {
        const cidB = 'bafybeigetpinbypaymentproviderarraybbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
        stubPinService({
          byPayment: {
            schemaVersion: 1,
            pins: [pinServiceDoc, { ...pinServiceDoc, cid: cidB, claimTxid: 'dd'.repeat(32) }]
          }
        })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([CONFIRMED_TX])

        const result = await uut.getPinByPayment({ txid: PAYMENT_TXID })

        assert.lengthOf(result.pins, 2)
      })

      it('should fall back to the ledger + pin-status when the pin-service has no by-payment route', async () => {
        stubPinService({
          byPaymentStatus: 404,
          pinStatusByCid: { [CID]: rawPinRecord }
        })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([CONFIRMED_TX])

        await uut.settlementLedger.markSettled({
          reference: 'ledger-fallback',
          paymentTxid: PAYMENT_TXID,
          claimTxid: CLAIM_TXID,
          cid: CID,
          filename: 'test.txt'
        })

        const result = await uut.getPinByPayment({ txid: PAYMENT_TXID })

        assert.lengthOf(result.pins, 1)
        const pin = result.pins[0]
        assert.equal(pin.cid, CID)
        assert.equal(pin.pinStatus, 'pinned')
        assert.isTrue(pin.pinned)
        assert.equal(pin.satsPaid, 4000)
        assert.equal(pin.claimTxid, CLAIM_TXID)

        // Internal bookkeeping / raw TX objects must never leak.
        assert.notProperty(pin, 'pobTxDetails')
        assert.notProperty(pin, 'claimTxDetails')
        assert.notProperty(pin, 'downloadTries')
        assert.notProperty(pin, 'nextRetryAt')
        assert.notProperty(pin, 'claimTxids')
        assert.notProperty(pin, 'pobTxids')
        assert.notProperty(pin, 'tokensBurned')
      })

      it('should derive pinStatus rejected when validClaim is false, even if dataPinned is true', async () => {
        stubPinService({ byPayment: { ...pinServiceDoc, validClaim: false, dataPinned: true } })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([CONFIRMED_TX])

        const result = await uut.getPinByPayment({ txid: PAYMENT_TXID })

        assert.equal(result.pins[0].pinStatus, 'rejected')
        assert.isFalse(result.pins[0].validClaim)
      })

      it('should ignore a pin-service record linked to a different payment txid', async () => {
        const otherTxid = 'ef'.repeat(32)
        stubPinService({ byPayment: { ...pinServiceDoc, proofOfBurnTxid: otherTxid, paymentTxid: otherTxid } })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([undefined])

        try {
          await uut.getPinByPayment({ txid: PAYMENT_TXID })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 404)
          assert.equal(err.code, 'PAYMENT_NOT_FOUND')
        }
      })
    })

    describe('no claim backed by the txid (404 PAYMENT_NOT_FOUND)', () => {
      it('should return 404 PAYMENT_NOT_FOUND when the tx is unknown and nothing backs it', async () => {
        stubPinService({ byPaymentStatus: 404 })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([undefined])

        try {
          await uut.getPinByPayment({ txid: PAYMENT_TXID })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 404)
          assert.equal(err.code, 'PAYMENT_NOT_FOUND')
          assert.equal(err.message, `No pin claim is backed by payment txid ${PAYMENT_TXID}.`)
        }
      })

      it('should return 404 for an old, confirmed payment that no claim backs', async () => {
        stubPinService({ byPaymentStatus: 404 })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([CONFIRMED_TX])

        try {
          await uut.getPinByPayment({ txid: PAYMENT_TXID })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 404)
          assert.equal(err.code, 'PAYMENT_NOT_FOUND')
        }
      })

      it('should fail open on a pin-service error (not 500) and still return 404', async () => {
        stubPinService({ byPaymentStatus: 503 })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([undefined])

        try {
          await uut.getPinByPayment({ txid: PAYMENT_TXID })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 404)
          assert.equal(err.code, 'PAYMENT_NOT_FOUND')
        }
      })

      it('should return an unstamped error (-> 500) when the chain lookup itself fails', async () => {
        stubPinService({ byPaymentStatus: 404 })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').rejects(new Error('socket hang up'))

        try {
          await uut.getPinByPayment({ txid: PAYMENT_TXID })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.isUndefined(err.status)
          assert.include(err.message, `Could not fetch payment TX ${PAYMENT_TXID}`)
        }
      })
    })

    describe('payment observed but claim not settled (202)', () => {
      it('should report claimPending for a payment that is ~3 seconds old', async () => {
        stubPinService({ byPaymentStatus: 404 })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([FRESH_TX])

        const result = await uut.getPinByPayment({ txid: PAYMENT_TXID })

        assert.isTrue(result.claimPending)
        assert.isAbove(result.retryAfter, 0)
        assert.equal(result.paymentTxid, PAYMENT_TXID)
        assert.equal(result.payment.paymentTxid, PAYMENT_TXID)
        assert.isFalse(result.payment.confirmed)
        assert.isArray(result.pins)
        assert.lengthOf(result.pins, 0)
      })

      it('should report claimPending for an async x402 claim still in the ledger', async () => {
        stubPinService({ byPaymentStatus: 404 })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([FRESH_TX])

        await uut.settlementLedger.reservePayment({ reference: 'pending-claim', cid: CID, filename: 'test.txt' })
        await uut.settlementLedger.markClaimPending({
          reference: 'pending-claim',
          paymentTxid: PAYMENT_TXID,
          cid: CID,
          filename: 'test.txt'
        })

        const result = await uut.getPinByPayment({ txid: PAYMENT_TXID })

        assert.isTrue(result.claimPending)
        assert.isAbove(result.retryAfter, 0)
        assert.equal(result.cid, CID)
        assert.lengthOf(result.pins, 0)
      })

      it('should report claimPending while the pin-service has no pin-status record yet for a settled ledger claim', async () => {
        stubPinService({ byPaymentStatus: 404, pinStatusStatus: 404 })
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([FRESH_TX])

        await uut.settlementLedger.markSettled({
          reference: 'broadcast-not-indexed',
          paymentTxid: PAYMENT_TXID,
          claimTxid: CLAIM_TXID,
          cid: CID,
          filename: 'test.txt'
        })

        const result = await uut.getPinByPayment({ txid: PAYMENT_TXID })

        assert.isTrue(result.claimPending)
        assert.lengthOf(result.pins, 0)
      })
    })

    describe('pin-service URL handling', () => {
      it('should skip the pin-service lookup when pinServiceUrl is not configured', async () => {
        const orig = uut.config.pinServiceUrl
        uut.config.pinServiceUrl = ''
        try {
          const getStub = sandbox.stub(uut.axios, 'get')
          sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([undefined])

          try {
            await uut.getPinByPayment({ txid: PAYMENT_TXID })
            assert.fail('Unexpected code path')
          } catch (err) {
            assert.equal(err.status, 404)
          }

          assert.isFalse(getStub.called)
        } finally {
          uut.config.pinServiceUrl = orig
        }
      })
    })
  })

  describe('#generatePinClaim (x402 -> BCH pin claim wiring)', () => {
    const PAY_TO = '0x' + 'a'.repeat(40)
    const PAYER = '0x' + 'b'.repeat(40)
    const BCH_FUNDING_TXID = 'aa'.repeat(32)
    let origX402

    // Build a decoded x402 payment object (as extractX402Payment() returns).
    function makePayment (valueAtomic, overrides = {}) {
      return {
        x402Version: 2,
        scheme: 'exact',
        network: 'eip155:8453',
        amountAtomic: valueAtomic,
        from: PAYER,
        to: PAY_TO,
        nonce: '0x' + '1'.repeat(64),
        ...overrides
      }
    }

    // 1 MB at $0.02/MB = $0.02 (20000 atomic), above the ~$0.008 PS010 sats
    // cover (4,000-sat minimum at $182.77/BCH x1.1).
    const REQUIRED_1MB_ATOMIC = '20000'

    beforeEach(() => {
      origX402 = { ...uut.config.x402 }
      delete process.env.X402_ASYNC_CLAIM
      uut.config.x402 = {
        ...origX402,
        asyncClaimEnabled: false,
        usdcPayToAddress: PAY_TO,
        spotBuffer: 1.1,
        minChargeUsdc: 0.01
      }
      sandbox.stub(uut, 'stat').resolves({ cid: CID, fileSize: 1000000 })
      sandbox.stub(uut, '_getPinServiceQuote').resolves({ address: PAYOUT_ADDRESS, satsPerMb: 2000 })
      sandbox.stub(uut.pricingProvider, 'getSpotRateUsdPerBch').resolves(182.77)
      // Default: no existing pin record for this CID (fresh-CID paid path).
      sandbox.stub(uut, '_getPinRecord').resolves(null)
      // Default: the funding UTXO fetch returns a spendable UTXO (no network).
      sandbox.stub(uut, '_fetchFundingUtxos').resolves([
        { tx_hash: 'ab'.repeat(32), tx_pos: 0, value: 50000, height: 800000 }
      ])
      // Keep retry backoff instantaneous in tests unless a test overrides it.
      uut.sleep = async () => {}
      sandbox.stub(uut, 'sleep').callsFake(async () => {})
    })

    afterEach(() => {
      uut.config.x402 = origX402
    })

    it('should return alreadyPinned (200) for an already-claimed CID without charging or broadcasting', async () => {
      const claimTxid = 'cc'.repeat(32)
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
      const claimStub = sandbox.stub(uut, 'createPinClaim').resolves({ claimTxid: 'x' })
      uut._getPinRecord.resolves({
        cid: CID,
        claimTxid,
        proofOfBurnTxid: PAYMENT_TXID,
        dataPinned: true,
        validClaim: true
      })

      const result = await uut.generatePinClaim({
        cid: CID,
        filename: 'test.txt',
        x402Payment: makePayment(REQUIRED_1MB_ATOMIC)
      })

      assert.deepEqual(result, {
        alreadyPinned: true,
        cid: CID,
        claimTxid,
        proofOfBurnTxid: PAYMENT_TXID,
        dataPinned: true
      })
      assert.isFalse(sendStub.called, 'must not broadcast BCH for an already-pinned CID')
      assert.isFalse(claimStub.called, 'must not create a second pin claim')
      const records = await uut.settlementLedger.listRecords()
      assert.lengthOf(records, 0, 'must not write to the settlement ledger')
    })

    it('should return alreadyPinned even when no x402 payment is presented', async () => {
      const claimTxid = 'dd'.repeat(32)
      uut._getPinRecord.resolves({
        cid: CID,
        claimTxid,
        proofOfBurnTxid: PAYMENT_TXID,
        dataPinned: true,
        validClaim: true
      })

      const result = await uut.generatePinClaim({ cid: CID, filename: 'test.txt' })

      assert.isTrue(result.alreadyPinned)
      assert.equal(result.claimTxid, claimTxid)
      assert.equal(result.proofOfBurnTxid, PAYMENT_TXID)
    })

    it('should fall through to the normal 402 path when the pin lookup fails', async () => {
      uut._getPinRecord.rejects(new Error('pin-service unreachable'))
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)

      try {
        await uut.generatePinClaim({ cid: CID, filename: 'test.txt' })
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 402)
        assert.include(err.message, 'x402 payment is required')
      }

      assert.isFalse(sendStub.called, 'lookup failure must not make the claim free')
    })

    it('should fall through to the normal paid flow when there is no pin record', async () => {
      uut._getPinRecord.resolves(null)
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
      sandbox.stub(uut, 'createPinClaim').resolves({ claimTxid: 'fresh-claim-txid' })

      const result = await uut.generatePinClaim({
        cid: CID,
        filename: 'test.txt',
        x402Payment: makePayment(REQUIRED_1MB_ATOMIC)
      })

      assert.isTrue(result.success)
      assert.equal(result.paymentTxid, BCH_FUNDING_TXID)
      assert.equal(result.claimTxid, 'fresh-claim-txid')
      assert.isTrue(sendStub.calledOnce)
    })

    it('should return a pending claim (no charge, no broadcast) when the ledger has a recent settled claim', async () => {
      const claimTxid = 'ef'.repeat(32)
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
      const claimStub = sandbox.stub(uut, 'createPinClaim').resolves({ claimTxid: 'x' })
      uut._getPinRecord.resolves(null)
      await uut.settlementLedger.markSettled({
        reference: 'ledger-pending-ref',
        cid: CID,
        paymentTxid: BCH_FUNDING_TXID,
        claimTxid
      })

      const result = await uut.generatePinClaim({
        cid: CID,
        filename: 'test.txt',
        x402Payment: makePayment(REQUIRED_1MB_ATOMIC)
      })

      assert.isFalse(result.alreadyPinned)
      assert.isTrue(result.claimPending)
      assert.equal(result.claimTxid, claimTxid)
      assert.isFalse(sendStub.called, 'must not broadcast BCH while a claim is pending')
      assert.isFalse(claimStub.called, 'must not create a second pin claim')
      const records = await uut.settlementLedger.listRecords()
      assert.lengthOf(records, 1, 'must not write a second settlement ledger record')
    })

    it('should validate payment, fund the BCH claim, and proceed through createPinClaimBCH', async () => {
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
      sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([
        { txid: BCH_FUNDING_TXID, vout: [{ value: 2000, scriptPubKey: { addresses: [PAYOUT_ADDRESS] } }] }
      ])

      const result = await uut.generatePinClaim({
        cid: CID,
        filename: 'test.txt',
        x402Payment: makePayment(REQUIRED_1MB_ATOMIC)
      })

      assert.isTrue(result.success)
      assert.equal(result.paymentTxid, BCH_FUNDING_TXID)
      assert.equal(result.claimTxid, 'fake-claim-txid')
      assert.equal(result.x402.payer, PAYER)
      assert.equal(result.x402.amountAtomic, REQUIRED_1MB_ATOMIC)
      assert.equal(result.x402.amountUsdc, 0.02)

      // The stager funded the PS010 quote itself (4,000 sats: the flat minimum
      // payment floor for 1 MB at 2,000 sats/MB).
      assert.isTrue(sendStub.calledOnce)
      assert.deepEqual(sendStub.firstCall.args[0], [
        { address: PAYOUT_ADDRESS, amountSat: 4000 }
      ])
    })

    it('should reject an underpaid x402 payment with a 402 and never fund the claim', async () => {
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
      const claimStub = sandbox.stub(uut, 'createPinClaim').resolves({ claimTxid: 'x' })

      try {
        await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment('5000')
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 402)
        assert.include(err.message, 'x402 payment rejected')
        assert.include(err.message, 'underpaid')
      }

      assert.isFalse(sendStub.called, 'must not spend BCH on an underpaid request')
      assert.isFalse(claimStub.called, 'must not create a pin claim on an underpaid request')
    })

    it('should require an x402 payment', async () => {
      try {
        await uut.generatePinClaim({ cid: CID, filename: 'test.txt' })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 402)
        assert.include(err.message, 'x402 payment is required')
      }
    })

    it('should reject a payment addressed to the wrong payTo', async () => {
      try {
        await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { to: '0x' + 'f'.repeat(40) })
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 402)
        assert.include(err.message, 'addressed to')
      }
    })

    it('should price against the real CID size, not a smaller client-declared size', async () => {
      // Client claims 0.1 MB, but the CID is 5 MB: quote must cover 5 MB.
      uut.stat.resolves({ cid: CID, fileSize: 5000000 })
      sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)

      try {
        await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          sizeInMb: 0.1,
          x402Payment: makePayment(REQUIRED_1MB_ATOMIC)
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 402)
        assert.include(err.message, 'underpaid')
      }
    })

    it('should require a cid', async () => {
      try {
        await uut.generatePinClaim({ filename: 'test.txt', x402Payment: makePayment('999999') })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'cid required to create a pin claim.')
      }
    })

    it('should require a filename', async () => {
      try {
        await uut.generatePinClaim({ cid: CID, x402Payment: makePayment('999999') })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'filename required to create a pin claim.')
      }
    })

    it('should reject a CID whose size can not be determined', async () => {
      uut.stat.resolves({ cid: CID, fileSize: 0 })

      try {
        await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment(REQUIRED_1MB_ATOMIC)
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Could not determine the size')
      }
    })

    it('should reject a file above the 100 MB cap', async () => {
      uut.stat.resolves({ cid: CID, fileSize: 100000001 })

      try {
        await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment('999999999')
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'File exceeds max file size')
      }
    })

    it('should fail if the BCH payment can not be broadcast', async () => {
      sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(null)

      try {
        await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment(REQUIRED_1MB_ATOMIC)
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Failed to broadcast the BCH payment')
      }
    })

    it('should fail if the wallet can not send BCH', async () => {
      sandbox.stub(uut.adapters.wallet.bchWallet, 'send').value(undefined)

      try {
        await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment(REQUIRED_1MB_ATOMIC)
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'does not implement send()')
      }
    })

    it('should require the x402 amount to cover the min charge for tiny files', async () => {
      // 10 bytes -> min charge floor is $0.01 (10000 atomic); PS010 sats cover
      // (4,000 sats at $182.77/BCH x1.1 = ~$0.008) is below $0.01.
      uut.stat.resolves({ cid: CID, fileSize: 10 })
      sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
      sandbox.stub(uut, 'createPinClaim').resolves({ claimTxid: 'fake-claim-txid' })

      try {
        await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment('9999')
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 402)
        assert.include(err.message, 'underpaid')
      }

      const result = await uut.generatePinClaim({
        cid: CID,
        filename: 'test.txt',
        x402Payment: makePayment('10000')
      })
      assert.isTrue(result.success)
      assert.equal(result.x402.requiredUsdc, 0.01)
    })

    it('should floor the quote at the min-charge constant for tiny files', async () => {
      // With a near-zero spot rate the USDC equivalent floors at $0.01.
      uut.pricingProvider.getSpotRateUsdPerBch.resolves(0.01)
      uut.stat.resolves({ cid: CID, fileSize: 10 })
      sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
      sandbox.stub(uut, 'createPinClaim').resolves({ claimTxid: 'fake-claim-txid' })

      const quote = await uut.pricingProvider.priceRequestBytes(10)
      assert.isTrue(quote.minChargeApplied)
      assert.equal(quote.usdcAtomic, '10000')

      try {
        await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment('9999')
        })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 402)
        assert.include(err.message, 'underpaid')
      }

      const result = await uut.generatePinClaim({
        cid: CID,
        filename: 'test.txt',
        x402Payment: makePayment('10000')
      })
      assert.isTrue(result.success)
      assert.equal(result.x402.requiredUsdc, 0.01)
    })

    describe('quote authority for the replay window', () => {
      // Fresh computation for 1 MB: $0.02/MB meter = 20000 atomic
      // (above the ~8044 atomic PS010 sats cover).
      const OTHER_CID = 'bafybeiajaoslkqayf4neju6tjywgmnsobdho5kfoerh6e3ry2jj46x64ce'

      function stubPaidClaim () {
        sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([
          { txid: BCH_FUNDING_TXID, vout: [{ value: 2000, scriptPubKey: { addresses: [PAYOUT_ADDRESS] } }] }
        ])
      }

      it('should accept a payment that covered its recorded 402 quote after a price tick', async () => {
        stubPaidClaim()
        const sendStub = uut.adapters.wallet.bchWallet.send
        // 402 quote was produced at a slightly lower price (10943 atomic);
        // the handler's fresh computation is now 20000 atomic.
        uut.quoteStore.record(CID, '10943')

        const result = await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment('10943')
        })

        assert.isTrue(result.success)
        assert.equal(result.x402.amountAtomic, '10943')
        assert.equal(result.x402.requiredUsdc, 0.010943)
        assert.isTrue(sendStub.calledOnce)
      })

      it('should reject the recorded quote as underpaid once its TTL has expired', async () => {
        stubPaidClaim()
        let now = 1000
        uut.quoteStore = createQuoteStore({ ttlMs: 60000, nowFn: () => now })
        uut.quoteStore.record(CID, '10943')
        now += 60001

        try {
          await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment('10943')
          })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 402)
          assert.include(err.message, 'underpaid')
        }

        assert.isFalse(uut.adapters.wallet.bchWallet.send.called)
      })

      it('should reject a payment that is below the recorded quote', async () => {
        stubPaidClaim()
        const claimStub = sandbox.stub(uut, 'createPinClaim').resolves({ claimTxid: 'x' })
        uut.quoteStore.record(CID, '10943')

        try {
          await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment('10942')
          })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 402)
          assert.include(err.message, 'underpaid')
        }

        assert.isFalse(uut.adapters.wallet.bchWallet.send.called)
        assert.isFalse(claimStub.called)
      })

      it('should ignore a recorded quote for a different CID', async () => {
        stubPaidClaim()
        uut.quoteStore.record(OTHER_CID, '10943')

        try {
          await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment('10943')
          })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 402)
          assert.include(err.message, 'underpaid')
        }

        assert.isFalse(uut.adapters.wallet.bchWallet.send.called)
      })

      it('should keep rejecting underpayment when no quote was recorded', async () => {
        stubPaidClaim()

        try {
          await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment('10999')
          })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 402)
          assert.include(err.message, 'underpaid')
        }

        assert.isFalse(uut.adapters.wallet.bchWallet.send.called)
      })
    })

    describe('settlement ledger + claim retry', () => {
      const PAYMENT_TX = {
        txid: BCH_FUNDING_TXID,
        vout: [{ value: 2000, scriptPubKey: { addresses: [PAYOUT_ADDRESS] } }]
      }

      function stubSuccessfulClaim () {
        sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([PAYMENT_TX])
      }

      it('should reject a replayed payment payload without double-counting', async () => {
        stubSuccessfulClaim()
        const nonce = '0x' + '9'.repeat(64)
        const payment = makePayment(REQUIRED_1MB_ATOMIC, { nonce })

        const first = await uut.generatePinClaim({ cid: CID, filename: 'test.txt', x402Payment: payment })
        assert.isTrue(first.success)
        assert.equal(first.x402.reference, nonce)
        assert.equal(uut.adapters.wallet.bchWallet.send.callCount, 1)

        try {
          await uut.generatePinClaim({ cid: CID, filename: 'test.txt', x402Payment: payment })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 402)
          assert.include(err.message, 'already been used')
        }

        assert.equal(uut.adapters.wallet.bchWallet.send.callCount, 1)

        const records = await uut.settlementLedger.listRecords()
        assert.lengthOf(records, 1)
        assert.equal(records[0].reference, nonce)
        assert.equal(records[0].status, 'settled')
        assert.isTrue(records[0].consumed)
        assert.equal(records[0].paymentTxid, BCH_FUNDING_TXID)
        assert.equal(records[0].claimTxid, 'fake-claim-txid')
      })

      it('should record the facilitator that handled the payment', async () => {
        stubSuccessfulClaim()
        const nonce = '0x' + '7'.repeat(64)
        recordPaymentFacilitator(nonce, 'cdp')

        const result = await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
        })

        assert.equal(result.x402.facilitator, 'cdp')
        const record = await uut.settlementLedger.getRecord(nonce)
        assert.equal(record.facilitator, 'cdp')
        assert.equal(record.status, 'settled')
      })

      it('should retry the pin claim (not the broadcast) while the tx propagates', async () => {
        const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
        const claimStub = sandbox.stub(uut, 'createPinClaim')
        claimStub.onCall(0).rejects(new Error('Payment TX not found on the blockchain.'))
        claimStub.onCall(1).rejects(new Error('Payment TX not found on the blockchain.'))
        claimStub.onCall(2).resolves({ paymentTxid: BCH_FUNDING_TXID, claimTxid: 'retried-claim-txid' })

        const nonce = '0x' + '8'.repeat(64)
        const result = await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
        })

        assert.isTrue(result.success)
        assert.equal(result.claimTxid, 'retried-claim-txid')
        assert.isTrue(sendStub.calledOnce, 'broadcast must not be retried')
        assert.equal(claimStub.callCount, 3)
        assert.equal(uut.sleep.callCount, 2)
        assert.equal(uut.sleep.firstCall.args[0], 5000)
        assert.equal(uut.sleep.secondCall.args[0], 15000)

        const record = await uut.settlementLedger.getRecord(nonce)
        assert.equal(record.status, 'settled')
        assert.equal(record.claimTxid, 'retried-claim-txid')
        assert.equal(record.paymentTxid, BCH_FUNDING_TXID)
      })

      it('should surface a clear error and leave the payment unconsumed when all retries fail', async () => {
        const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
        const claimStub = sandbox.stub(uut, 'createPinClaim')
          .rejects(new Error('Payment TX not found on the blockchain.'))
        const nonce = '0x' + '6'.repeat(64)

        try {
          await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
          })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.include(err.message, 'Failed to create pin claim after 3 attempt(s)')
          assert.equal(err.paymentTxid, BCH_FUNDING_TXID)
          assert.equal(err.attempts, 3)
        }

        assert.isTrue(sendStub.calledOnce)
        assert.equal(claimStub.callCount, 3)

        const failed = await uut.settlementLedger.getRecord(nonce)
        assert.equal(failed.status, 'failed')
        assert.isFalse(failed.consumed)
        assert.isNull(failed.claimTxid)
        assert.include(failed.lastError, 'Payment TX not found')

        // After operator intervention the same payment reference can be retried.
        claimStub.reset()
        claimStub.resolves({ claimTxid: 'recovered-claim-txid' })

        const retried = await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
        })
        assert.isTrue(retried.success)
        assert.equal(retried.claimTxid, 'recovered-claim-txid')

        const settled = await uut.settlementLedger.getRecord(nonce)
        assert.equal(settled.status, 'settled')
        assert.isTrue(settled.consumed)
        assert.equal(settled.attempts, 2)
      })

      it('should mark the ledger failed (not consumed) when the BCH broadcast fails', async () => {
        sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(null)
        const nonce = '0x' + '5'.repeat(64)

        try {
          await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
          })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.include(err.message, 'Failed to broadcast the BCH payment')
        }

        const record = await uut.settlementLedger.getRecord(nonce)
        assert.equal(record.status, 'failed')
        assert.isFalse(record.consumed)
      })

      describe('idempotent retry: reuse a previously broadcast paymentTxid', () => {
        const STORED_TXID = 'ee'.repeat(32)

        // A funding tx from a previous attempt that pays the payout address.
        const STORED_TX = {
          txid: STORED_TXID,
          vout: [{ value: 2000, scriptPubKey: { addresses: [PAYOUT_ADDRESS] } }]
        }

        async function seedFailedRecord (nonce, paymentTxid) {
          await uut.settlementLedger.markFailed({
            reference: nonce,
            paymentTxid,
            error: new Error('nginx 504 after broadcast')
          })
        }

        it('should reuse an on-chain stored paymentTxid and not fund again', async () => {
          const nonce = '0x' + 'c'.repeat(64)
          await seedFailedRecord(nonce, STORED_TXID)

          const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
          const getTxStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([STORED_TX])
          const claimStub = sandbox.stub(uut, 'createPinClaim').resolves({ claimTxid: 'reused-claim-txid' })
          const logStub = sandbox.stub(console, 'log')

          const result = await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
          })

          assert.isTrue(result.success)
          assert.equal(result.paymentTxid, STORED_TXID)
          assert.equal(result.claimTxid, 'reused-claim-txid')
          assert.isFalse(sendStub.called, 'must not broadcast a second BCH funding tx')
          assert.isTrue(getTxStub.calledOnceWithExactly([STORED_TXID]))
          assert.isTrue(claimStub.calledOnce)
          assert.equal(claimStub.firstCall.args[0].paymentTxid, STORED_TXID)

          // Loud log line so operators can grep reuse events.
          const logged = logStub.args.map(args => args.join(' ')).join('\n')
          assert.include(
            logged,
            `[x402] reusing previously broadcast funding paymentTxid=${STORED_TXID} for payment reference ${nonce} (retry after failed claim)`
          )

          const settled = await uut.settlementLedger.getRecord(nonce)
          assert.equal(settled.status, 'settled')
          assert.isTrue(settled.consumed)
          assert.equal(settled.paymentTxid, STORED_TXID, 'the reused txid must be recorded on the settled record')
          assert.equal(settled.claimTxid, 'reused-claim-txid')
          assert.equal(settled.attempts, 2)
        })

        it('should fund fresh when the stored paymentTxid is not on chain', async () => {
          const nonce = '0x' + 'd'.repeat(64)
          await seedFailedRecord(nonce, STORED_TXID)

          const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
          sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').rejects(new Error('not found'))
          const claimStub = sandbox.stub(uut, 'createPinClaim').resolves({ claimTxid: 'fresh-claim-txid' })
          const warnStub = sandbox.stub(console, 'warn')

          const result = await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
          })

          assert.isTrue(result.success)
          assert.equal(result.paymentTxid, BCH_FUNDING_TXID)
          assert.isTrue(sendStub.calledOnce, 'a txid that is not on chain must be funded fresh')
          assert.equal(claimStub.firstCall.args[0].paymentTxid, BCH_FUNDING_TXID)

          const warned = warnStub.args.map(args => args.join(' ')).join('\n')
          assert.include(warned, `[x402] stored paymentTxid=${STORED_TXID} not found on chain — funding fresh`)

          const settled = await uut.settlementLedger.getRecord(nonce)
          assert.equal(settled.status, 'settled')
          assert.equal(settled.paymentTxid, BCH_FUNDING_TXID)
        })

        it('should fund fresh (existing behaviour) when there is no prior record', async () => {
          const nonce = '0x' + 'e'.repeat(64)
          const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
          const getTxStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData')
          const claimStub = sandbox.stub(uut, 'createPinClaim').resolves({ claimTxid: 'fresh-claim-txid' })

          const result = await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
          })

          assert.isTrue(result.success)
          assert.equal(result.paymentTxid, BCH_FUNDING_TXID)
          assert.isTrue(sendStub.calledOnce)
          assert.isFalse(getTxStub.called, 'no on-chain lookup without a stored paymentTxid')
          assert.equal(claimStub.firstCall.args[0].paymentTxid, BCH_FUNDING_TXID)
        })

        it('should fund fresh when the failed record has no paymentTxid', async () => {
          const nonce = '0x' + 'f'.repeat(64)
          await seedFailedRecord(nonce, null)

          const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
          const getTxStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData')
          const claimStub = sandbox.stub(uut, 'createPinClaim').resolves({ claimTxid: 'fresh-claim-txid' })

          const result = await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
          })

          assert.isTrue(result.success)
          assert.equal(result.paymentTxid, BCH_FUNDING_TXID)
          assert.isTrue(sendStub.calledOnce)
          assert.isFalse(getTxStub.called)
          assert.equal(claimStub.firstCall.args[0].paymentTxid, BCH_FUNDING_TXID)
        })

        it('should still reuse an on-chain txid that does not pay the payout address (fail closed, never double-fund)', async () => {
          const nonce = '0x' + '9'.repeat(63) + '8'
          await seedFailedRecord(nonce, STORED_TXID)

          const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
          sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([
            { txid: STORED_TXID, vout: [{ value: 2000, scriptPubKey: { addresses: [OTHER_ADDRESS] } }] }
          ])
          const claimStub = sandbox.stub(uut, 'createPinClaim').resolves({ claimTxid: 'x' })

          const result = await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
          })

          assert.isTrue(result.success)
          assert.equal(result.paymentTxid, STORED_TXID)
          assert.isFalse(sendStub.called, 'an on-chain stored txid must never trigger a second broadcast')
          assert.equal(claimStub.firstCall.args[0].paymentTxid, STORED_TXID)
        })
      })

      it('should honor X402_CLAIM_RETRY_* env overrides', () => {
        const keys = [
          'X402_CLAIM_RETRY_ATTEMPTS',
          'X402_CLAIM_RETRY_BASE_DELAY_MS',
          'X402_CLAIM_RETRY_MULTIPLIER',
          'X402_CLAIM_RETRY_MAX_DELAY_MS',
          'X402_CLAIM_RETRY_DELAYS_MS'
        ]
        const saved = {}
        for (const key of keys) {
          saved[key] = process.env[key]
          delete process.env[key]
        }

        try {
          // Defaults: 3 attempts, 5s then 15s (exponential x3, capped at 60s).
          const defaults = uut._getClaimRetryConfig()
          assert.equal(defaults.attempts, 3)
          assert.equal(uut._claimRetryDelay(1, defaults), 5000)
          assert.equal(uut._claimRetryDelay(2, defaults), 15000)
          assert.equal(uut._claimRetryDelay(3, defaults), 45000)
          assert.equal(uut._claimRetryDelay(4, defaults), 60000)

          process.env.X402_CLAIM_RETRY_ATTEMPTS = '2'
          process.env.X402_CLAIM_RETRY_BASE_DELAY_MS = '100'
          process.env.X402_CLAIM_RETRY_MULTIPLIER = '2'
          process.env.X402_CLAIM_RETRY_MAX_DELAY_MS = '150'
          const envCfg = uut._getClaimRetryConfig()
          assert.equal(envCfg.attempts, 2)
          assert.equal(uut._claimRetryDelay(1, envCfg), 100)
          assert.equal(uut._claimRetryDelay(2, envCfg), 150)

          process.env.X402_CLAIM_RETRY_DELAYS_MS = '7, 9'
          const explicit = uut._getClaimRetryConfig()
          assert.deepEqual(explicit.delaysMs, [7, 9])
          assert.equal(uut._claimRetryDelay(1, explicit), 7)
          assert.equal(uut._claimRetryDelay(2, explicit), 9)
          assert.equal(uut._claimRetryDelay(5, explicit), 9)
        } finally {
          for (const key of keys) {
            if (saved[key] === undefined) {
              delete process.env[key]
            } else {
              process.env[key] = saved[key]
            }
          }
        }
      })
    })

    describe('phase timing logs', () => {
      const PAYMENT_TX_BODY = {
        txid: BCH_FUNDING_TXID,
        vout: [{ value: 2000, scriptPubKey: { addresses: [PAYOUT_ADDRESS] } }]
      }

      // Parse the structured summary line into key=value pairs (loose: the
      // values stay strings, assertions convert/compare as needed).
      function parseTimingLine (line) {
        assert.include(line, '[x402] generatePinClaim timing')
        const pairs = {}
        for (const token of String(line).split(/\s+/)) {
          const idx = token.indexOf('=')
          if (idx > 0) pairs[token.slice(0, idx)] = token.slice(idx + 1)
        }
        return pairs
      }

      function timingCalls (stub) {
        return stub.getCalls()
          .map(c => String(c.args[0]))
          .filter(msg => msg.includes('[x402] generatePinClaim timing'))
      }

      it('should log one timing summary line with all phases on success', async () => {
        const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([PAYMENT_TX_BODY])
        const log = sandbox.stub(console, 'log')
        const error = sandbox.stub(console, 'error')

        const result = await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment(REQUIRED_1MB_ATOMIC)
        })

        // Existing behavior unchanged.
        assert.isTrue(result.success)
        assert.equal(result.paymentTxid, BCH_FUNDING_TXID)
        assert.equal(result.claimTxid, 'fake-claim-txid')
        assert.isTrue(sendStub.calledOnce)

        const calls = timingCalls(log)
        assert.lengthOf(calls, 1, 'exactly one summary timing line on success')
        const pairs = parseTimingLine(calls[0])
        assert.equal(pairs.cid, CID)
        assert.equal(pairs.paymentTxid, BCH_FUNDING_TXID)
        assert.equal(pairs.ok, 'true')
        assert.equal(pairs.failedPhase, 'none')
        for (const key of ['validate', 'fund', 'claim', 'settle', 'total']) {
          assert.match(pairs[key], /^\d+$/, `${key} must be an integer ms value`)
        }
        const phaseSum = ['validate', 'fund', 'claim', 'settle']
          .reduce((sum, key) => sum + Number(pairs[key]), 0)
        assert.isAtLeast(Number(pairs.total), phaseSum)
        assert.lengthOf(timingCalls(error), 0, 'no failure timing line on success')
      })

      it('should log failedPhase=claim on claim failure and keep retry semantics unchanged', async () => {
        sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
        const claimStub = sandbox.stub(uut, 'createPinClaim')
          .rejects(new Error('Payment TX not found on the blockchain.'))
        const log = sandbox.stub(console, 'log')
        const error = sandbox.stub(console, 'error')
        const warn = sandbox.stub(console, 'warn')

        try {
          await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment(REQUIRED_1MB_ATOMIC)
          })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.include(err.message, 'Failed to create pin claim after 3 attempt(s)')
        }

        // Existing retry behavior unchanged: 3 attempts, 5s then 15s backoff.
        assert.equal(claimStub.callCount, 3)
        assert.equal(uut.sleep.callCount, 2)
        assert.equal(uut.sleep.firstCall.args[0], 5000)
        assert.equal(uut.sleep.secondCall.args[0], 15000)

        const calls = timingCalls(error)
        assert.lengthOf(calls, 1, 'exactly one summary timing line on failure')
        const pairs = parseTimingLine(calls[0])
        assert.equal(pairs.cid, CID)
        assert.equal(pairs.paymentTxid, BCH_FUNDING_TXID)
        assert.equal(pairs.ok, 'false')
        assert.equal(pairs.failedPhase, 'claim')
        for (const key of ['validate', 'fund', 'claim', 'settle', 'total']) {
          assert.match(pairs[key], /^\d+$/)
        }
        assert.equal(pairs.settle, '0', 'phases after the failure are not timed')
        assert.lengthOf(timingCalls(log), 0, 'no success timing line on failure')

        // One attempt timing line per failed attempt (including the last one).
        const attemptLines = warn.getCalls()
          .map(c => String(c.args[0]))
          .filter(msg => msg.includes('[x402] pin claim attempt'))
        assert.lengthOf(attemptLines, 3)
        for (let i = 0; i < attemptLines.length; i++) {
          assert.include(attemptLines[i], `pin claim attempt ${i + 1}/3`)
          assert.match(attemptLines[i], /duration=\d+ms/)
        }
      })

      it('should log failedPhase=validate with paymentTxid=none when validation rejects before funding', async () => {
        const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
        sandbox.stub(console, 'log')
        const error = sandbox.stub(console, 'error')

        try {
          await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment('5000')
          })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 402)
          assert.include(err.message, 'underpaid')
        }

        // Existing behavior unchanged: no BCH spent on an underpaid request.
        assert.isFalse(sendStub.called)

        const calls = timingCalls(error)
        assert.lengthOf(calls, 1)
        const pairs = parseTimingLine(calls[0])
        assert.equal(pairs.ok, 'false')
        assert.equal(pairs.failedPhase, 'validate')
        assert.equal(pairs.paymentTxid, 'none')
        assert.match(pairs.validate, /^\d+$/)
        for (const key of ['fund', 'claim', 'settle']) {
          assert.equal(pairs[key], '0')
        }
      })

      it('should log a duration for every pin claim attempt (success and failure)', async () => {
        sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
        const claimStub = sandbox.stub(uut, 'createPinClaim')
        claimStub.onCall(0).rejects(new Error('Payment TX not found on the blockchain.'))
        claimStub.onCall(1).resolves({ paymentTxid: BCH_FUNDING_TXID, claimTxid: 'retried-claim-txid' })
        const log = sandbox.stub(console, 'log')
        const warn = sandbox.stub(console, 'warn')
        sandbox.stub(console, 'error')

        const result = await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment(REQUIRED_1MB_ATOMIC)
        })

        assert.isTrue(result.success)
        assert.equal(result.claimTxid, 'retried-claim-txid')

        const failureLines = warn.getCalls()
          .map(c => String(c.args[0]))
          .filter(msg => msg.includes('[x402] pin claim attempt 1/3'))
        assert.lengthOf(failureLines, 1, 'existing retry warn must still be emitted')
        assert.include(failureLines[0], 'Retrying in 5000ms')
        assert.match(failureLines[0], /duration=\d+ms/)

        const successLines = log.getCalls()
          .map(c => String(c.args[0]))
          .filter(msg => msg.includes('[x402] pin claim attempt 2/3'))
        assert.lengthOf(successLines, 1)
        assert.match(successLines[0], /duration=\d+ms/)
        assert.include(successLines[0], 'ok=true')
        // Existing success log string kept intact.
        assert.isTrue(log.getCalls().some(c =>
          String(c.args[0]).includes(`[x402] pin claim succeeded on attempt 2/3 for paymentTxid ${BCH_FUNDING_TXID}`)
        ))
      })
    })

    describe('async claim fork (X402_ASYNC_CLAIM)', () => {
      const PAYMENT_TX = {
        txid: BCH_FUNDING_TXID,
        vout: [{ value: 2000, scriptPubKey: { addresses: [PAYOUT_ADDRESS] } }]
      }

      function makeRunner (overrides = {}) {
        return {
          enqueue: sandbox.stub().returns(Promise.resolve()),
          ...overrides
        }
      }

      afterEach(() => {
        delete process.env.X402_ASYNC_CLAIM
      })

      it('flag off: sync path unchanged (claim + markSettled, no claimPending)', async () => {
        uut.config.x402.asyncClaimEnabled = false
        sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([PAYMENT_TX])
        const runner = makeRunner()
        uut.claimRunner = runner
        const pendingSpy = sandbox.spy(uut.settlementLedger, 'markClaimPending')
        const settledSpy = sandbox.spy(uut.settlementLedger, 'markSettled')
        const nonce = '0x' + 'a1'.repeat(32)

        const result = await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
        })

        assert.isTrue(result.success)
        assert.isUndefined(result.claimPending)
        assert.equal(result.paymentTxid, BCH_FUNDING_TXID)
        assert.equal(result.claimTxid, 'fake-claim-txid')
        assert.isFalse(pendingSpy.called, 'flag off must never markClaimPending')
        assert.isTrue(settledSpy.calledOnce)
        assert.isFalse(runner.enqueue.called, 'flag off must never enqueue a background claim')
        const record = await uut.settlementLedger.getRecord(nonce)
        assert.equal(record.status, 'settled')
        assert.equal(record.claimTxid, 'fake-claim-txid')
      })

      it('flag on: broadcasts funding, marks claim_pending, enqueues, returns async response', async () => {
        uut.config.x402.asyncClaimEnabled = true
        const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
        const claimStub = sandbox.stub(uut, 'createPinClaim')
        const runner = makeRunner()
        uut.claimRunner = runner
        const pendingSpy = sandbox.spy(uut.settlementLedger, 'markClaimPending')
        const settledSpy = sandbox.spy(uut.settlementLedger, 'markSettled')
        const nonce = '0x' + 'b2'.repeat(32)

        const result = await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
        })

        assert.isTrue(result.success)
        assert.isTrue(result.claimPending)
        assert.equal(result.cid, CID)
        assert.equal(result.paymentTxid, BCH_FUNDING_TXID)
        assert.equal(result.x402.payer, PAYER)
        assert.equal(result.x402.amountAtomic, REQUIRED_1MB_ATOMIC)
        assert.notProperty(result, 'claimTxid')
        assert.isTrue(sendStub.calledOnce, 'funding happens synchronously exactly once')
        assert.isFalse(claimStub.called, 'claim must not run in the handler')
        assert.isTrue(pendingSpy.calledOnce, 'markClaimPending must run before returning')
        assert.equal(pendingSpy.firstCall.args[0].reference, nonce)
        assert.equal(pendingSpy.firstCall.args[0].paymentTxid, BCH_FUNDING_TXID)
        assert.isFalse(settledSpy.called, 'handler must not mark settled in the async flow')
        assert.isTrue(runner.enqueue.calledOnce)
        assert.deepEqual(runner.enqueue.firstCall.args[0], {
          cid: CID,
          filename: 'test.txt',
          reference: nonce,
          paymentTxid: BCH_FUNDING_TXID
        })

        const record = await uut.settlementLedger.getRecord(nonce)
        assert.equal(record.status, 'claim_pending')
        assert.isTrue(record.consumed)
        assert.equal(record.paymentTxid, BCH_FUNDING_TXID)
        assert.isNull(record.claimTxid)

        // Funding lock is released before the background claim starts.
        assert.equal(uut.fundingLocks.size, 0)
      })

      it('flag on + funding fails: throws, marks failed (sync semantics), never marks pending or enqueues', async () => {
        uut.config.x402.asyncClaimEnabled = true
        sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(null)
        const runner = makeRunner()
        uut.claimRunner = runner
        const pendingSpy = sandbox.spy(uut.settlementLedger, 'markClaimPending')
        const nonce = '0x' + 'c3'.repeat(32)

        try {
          await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
          })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.include(err.message, 'Failed to broadcast the BCH payment')
        }

        assert.isFalse(pendingSpy.called)
        assert.isFalse(runner.enqueue.called)
        const record = await uut.settlementLedger.getRecord(nonce)
        assert.equal(record.status, 'failed')
        assert.isFalse(record.consumed, 'pre-broadcast failure stays unconsumed (no 202, no USDC settle)')
      })

      it('flag on + markClaimPending throws: error propagates, markFailed keeps paymentTxid, never enqueues', async () => {
        uut.config.x402.asyncClaimEnabled = true
        sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
        const runner = makeRunner()
        uut.claimRunner = runner
        sandbox.stub(uut.settlementLedger, 'markClaimPending').rejects(new Error('ledger write failed'))
        const nonce = '0x' + 'd4'.repeat(32)

        try {
          await uut.generatePinClaim({
            cid: CID,
            filename: 'test.txt',
            x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
          })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.include(err.message, 'ledger write failed')
        }

        assert.isFalse(runner.enqueue.called, 'must never enqueue without a persisted claim_pending')
        const record = await uut.settlementLedger.getRecord(nonce)
        assert.equal(record.status, 'failed')
        assert.isFalse(record.consumed)
        assert.equal(record.paymentTxid, BCH_FUNDING_TXID)
      })

      it('flag on + prior paymentTxid: reuses the on-chain txid and does not re-fund', async () => {
        uut.config.x402.asyncClaimEnabled = true
        const STORED_TXID = 'ef'.repeat(32)
        const nonce = '0x' + 'e5'.repeat(32)
        await uut.settlementLedger.markFailed({
          reference: nonce,
          paymentTxid: STORED_TXID,
          error: new Error('previous attempt failed')
        })
        const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(BCH_FUNDING_TXID)
        sandbox.stub(uut.adapters.wallet.bchWallet, 'getTxData').resolves([
          { txid: STORED_TXID, vout: [{ value: 2000, scriptPubKey: { addresses: [PAYOUT_ADDRESS] } }] }
        ])
        const runner = makeRunner()
        uut.claimRunner = runner

        const result = await uut.generatePinClaim({
          cid: CID,
          filename: 'test.txt',
          x402Payment: makePayment(REQUIRED_1MB_ATOMIC, { nonce })
        })

        assert.isTrue(result.claimPending)
        assert.equal(result.paymentTxid, STORED_TXID)
        assert.isFalse(sendStub.called, 'must not broadcast a second funding tx')
        assert.isTrue(runner.enqueue.calledOnce)
        assert.equal(runner.enqueue.firstCall.args[0].paymentTxid, STORED_TXID)
      })
    })
  })

  describe('#_fetchFundingUtxos (consumer-api primary, fulcrum last resort)', () => {
    const WALLET_ADDRESS = OTHER_ADDRESS
    const FULCRUM_BASE = 'https://fulcrum.example.com/v6'
    const FREE_BCH_BASE = 'https://free-bch.example.com/'
    const TOKENTIGER_BASE = 'https://cashstack.tokentiger.com/'
    const FREE_BCH_URL = `${FREE_BCH_BASE}bch/utxos`
    const TOKENTIGER_URL = `${TOKENTIGER_BASE}bch/utxos`
    const FULCRUM_URL = `${FULCRUM_BASE}/fulcrum/utxos/${WALLET_ADDRESS}`
    let origX402

    beforeEach(() => {
      origX402 = { ...uut.config.x402 }
      uut.config.x402 = {
        ...origX402,
        bchApiUrl: FULCRUM_BASE,
        utxoConsumerUrls: [FREE_BCH_BASE, TOKENTIGER_BASE]
      }
      uut.utxoCache.clear()
    })

    afterEach(() => {
      uut.config.x402 = origX402
    })

    // Consumer-api response shape: [ { bchUtxos: [...] } ].
    function consumerResponse (utxos) {
      return { data: [{ bchUtxos: utxos }] }
    }

    it('should fetch and normalize UTXOs from the first consumer source (no fulcrum call)', async () => {
      const postStub = sandbox.stub(uut.axios, 'post').resolves(consumerResponse([
        { height: 982878, tx_hash: '11'.repeat(32), tx_pos: 1, value: 11468, isSlp: false },
        { height: 982900, tx_hash: '22'.repeat(32), tx_pos: 0, value: 5000, isSlp: null }
      ]))
      const getStub = sandbox.stub(uut.axios, 'get').resolves({
        data: { success: true, utxos: [] }
      })
      const warn = sandbox.stub(console, 'warn')

      const utxos = await uut._fetchFundingUtxos(WALLET_ADDRESS)

      assert.deepEqual(utxos, [
        { tx_hash: '11'.repeat(32), tx_pos: 1, value: 11468, height: 982878 },
        { tx_hash: '22'.repeat(32), tx_pos: 0, value: 5000, height: 982900 }
      ])
      assert.equal(postStub.callCount, 1)
      assert.equal(postStub.firstCall.args[0], FREE_BCH_URL)
      assert.deepEqual(postStub.firstCall.args[1], { address: WALLET_ADDRESS })
      assert.equal(postStub.firstCall.args[2].timeout, 15000)
      assert.isFalse(getStub.called, 'must not call fulcrum when the consumer-api succeeds')
      assert.isFalse(warn.called, 'a healthy primary consumer source must not warn')
    })

    it('should filter out SLP token UTXOs (isSlp === true)', async () => {
      sandbox.stub(uut.axios, 'post').resolves(consumerResponse([
        { height: 700685, tx_hash: 'aa'.repeat(32), tx_pos: 0, value: 1000, isSlp: null },
        { height: 717331, tx_hash: 'bb'.repeat(32), tx_pos: 1, value: 546, isSlp: true },
        { height: 700686, tx_hash: 'cc'.repeat(32), tx_pos: 2, value: 19406, isSlp: false }
      ]))

      const utxos = await uut._fetchFundingUtxos(WALLET_ADDRESS)

      assert.deepEqual(utxos, [
        { tx_hash: 'aa'.repeat(32), tx_pos: 0, value: 1000, height: 700685 },
        { tx_hash: 'cc'.repeat(32), tx_pos: 2, value: 19406, height: 700686 }
      ])
    })

    it('should accept a non-array consumer-api response carrying bchUtxos', async () => {
      sandbox.stub(uut.axios, 'post').resolves({
        data: {
          address: WALLET_ADDRESS,
          bchUtxos: [
            { height: 700685, tx_hash: 'ab'.repeat(32), tx_pos: 0, value: 4000, isSlp: false }
          ]
        }
      })

      const utxos = await uut._fetchFundingUtxos(WALLET_ADDRESS)

      assert.deepEqual(utxos, [
        { tx_hash: 'ab'.repeat(32), tx_pos: 0, value: 4000, height: 700685 }
      ])
    })

    it('should fall back to the tokentiger consumer source when free-bch throws', async () => {
      const postStub = sandbox.stub(uut.axios, 'post')
      postStub.withArgs(FREE_BCH_URL).rejects(new Error('Request failed with status code 422'))
      postStub.withArgs(TOKENTIGER_URL).resolves(consumerResponse([
        { height: 700685, tx_hash: 'dd'.repeat(32), tx_pos: 0, value: 2000, isSlp: false }
      ]))
      const getStub = sandbox.stub(uut.axios, 'get')
      const warn = sandbox.stub(console, 'warn')

      const utxos = await uut._fetchFundingUtxos(WALLET_ADDRESS)

      assert.deepEqual(utxos, [
        { tx_hash: 'dd'.repeat(32), tx_pos: 0, value: 2000, height: 700685 }
      ])
      assert.equal(postStub.callCount, 2)
      assert.equal(postStub.firstCall.args[0], FREE_BCH_URL)
      assert.equal(postStub.secondCall.args[0], TOKENTIGER_URL)
      assert.deepEqual(postStub.secondCall.args[1], { address: WALLET_ADDRESS })
      assert.equal(postStub.secondCall.args[2].timeout, 15000)
      assert.isFalse(getStub.called, 'must not call fulcrum while a consumer source answers')

      const messages = warn.getCalls().map(c => String(c.args[0]))
      const fallbackLog = messages.find(m => m.includes('[x402] UTXO source fallback:'))
      assert.isString(fallbackLog, 'must log the consumer source fallback loudly')
      assert.include(fallbackLog, TOKENTIGER_URL)
      assert.include(fallbackLog, 'answered 200 in')
      assert.include(fallbackLog, 'with 1 UTXO(s)')
      assert.include(fallbackLog, 'earlier sources failed:')
      assert.include(fallbackLog, '422')
    })

    it('should fall back to the tokentiger consumer source when free-bch returns an empty list', async () => {
      const postStub = sandbox.stub(uut.axios, 'post')
      postStub.withArgs(FREE_BCH_URL).resolves(consumerResponse([]))
      postStub.withArgs(TOKENTIGER_URL).resolves(consumerResponse([
        { height: 700685, tx_hash: 'ee'.repeat(32), tx_pos: 0, value: 2500, isSlp: false }
      ]))
      const getStub = sandbox.stub(uut.axios, 'get')

      const utxos = await uut._fetchFundingUtxos(WALLET_ADDRESS)

      assert.deepEqual(utxos, [
        { tx_hash: 'ee'.repeat(32), tx_pos: 0, value: 2500, height: 700685 }
      ])
      assert.equal(postStub.callCount, 2)
      assert.isFalse(getStub.called, 'must not call fulcrum while a consumer source answers')
    })

    it('should fall back to the tokentiger consumer source when free-bch returns an unusable shape', async () => {
      const postStub = sandbox.stub(uut.axios, 'post')
      postStub.withArgs(FREE_BCH_URL).resolves({ data: { success: false } })
      postStub.withArgs(TOKENTIGER_URL).resolves(consumerResponse([
        { height: 700685, tx_hash: 'ef'.repeat(32), tx_pos: 0, value: 3000, isSlp: false }
      ]))

      const utxos = await uut._fetchFundingUtxos(WALLET_ADDRESS)

      assert.deepEqual(utxos, [
        { tx_hash: 'ef'.repeat(32), tx_pos: 0, value: 3000, height: 700685 }
      ])
      assert.equal(postStub.callCount, 2)
    })

    it('should use fulcrum as the last resort and log a loud operator warning', async () => {
      const postStub = sandbox.stub(uut.axios, 'post')
      postStub.withArgs(FREE_BCH_URL).rejects(new Error('free-bch 522'))
      postStub.withArgs(TOKENTIGER_URL).rejects(new Error('tokentiger timeout'))
      const getStub = sandbox.stub(uut.axios, 'get').resolves({
        data: {
          success: true,
          utxos: [
            { height: 982878, tx_hash: '33'.repeat(32), tx_pos: 1, value: 11468 },
            { height: 982900, tx_hash: '44'.repeat(32), tx_pos: 0, value: 5000 }
          ]
        }
      })
      const warn = sandbox.stub(console, 'warn')

      const utxos = await uut._fetchFundingUtxos(WALLET_ADDRESS)

      assert.deepEqual(utxos, [
        { tx_hash: '33'.repeat(32), tx_pos: 1, value: 11468, height: 982878 },
        { tx_hash: '44'.repeat(32), tx_pos: 0, value: 5000, height: 982900 }
      ])
      assert.equal(postStub.callCount, 2)
      assert.equal(getStub.callCount, 1)
      assert.equal(getStub.firstCall.args[0], FULCRUM_URL)
      assert.equal(getStub.firstCall.args[1].timeout, 15000)

      const messages = warn.getCalls().map(c => String(c.args[0]))
      const lastResortLog = messages.find(m =>
        m.includes('[x402] UTXO last-resort source (fulcrum) answered 200 in') &&
        m.includes('with 2 UTXO(s)')
      )
      assert.isString(lastResortLog, 'must log the fulcrum last-resort hit loudly')
      assert.include(lastResortLog, 'all consumer sources failed:')
      assert.include(lastResortLog, 'free-bch 522')
      assert.include(lastResortLog, 'tokentiger timeout')
    })

    it('should use fulcrum as the last resort when the consumer sources return empty lists', async () => {
      const postStub = sandbox.stub(uut.axios, 'post')
      postStub.withArgs(FREE_BCH_URL).resolves(consumerResponse([]))
      postStub.withArgs(TOKENTIGER_URL).resolves(consumerResponse([]))
      sandbox.stub(uut.axios, 'get').resolves({
        data: {
          success: true,
          utxos: [
            { height: 982878, tx_hash: '55'.repeat(32), tx_pos: 0, value: 9000 }
          ]
        }
      })
      const warn = sandbox.stub(console, 'warn')

      const utxos = await uut._fetchFundingUtxos(WALLET_ADDRESS)

      assert.deepEqual(utxos, [
        { tx_hash: '55'.repeat(32), tx_pos: 0, value: 9000, height: 982878 }
      ])
      const messages = warn.getCalls().map(c => String(c.args[0]))
      assert.isTrue(
        messages.some(m => m.includes('UTXO last-resort source (fulcrum)')),
        'must flag the fulcrum last-resort hit'
      )
    })

    it('should fall back to fulcrum when the consumer-api returns an unusable shape', async () => {
      const postStub = sandbox.stub(uut.axios, 'post')
      postStub.withArgs(FREE_BCH_URL).resolves({ data: [{ nope: true }] })
      postStub.withArgs(TOKENTIGER_URL).resolves({ data: [{ nope: true }] })
      sandbox.stub(uut.axios, 'get').resolves({
        data: {
          success: true,
          utxos: [
            { height: 982878, tx_hash: '66'.repeat(32), tx_pos: 0, value: 7000 }
          ]
        }
      })

      const utxos = await uut._fetchFundingUtxos(WALLET_ADDRESS)

      assert.deepEqual(utxos, [
        { tx_hash: '66'.repeat(32), tx_pos: 0, value: 7000, height: 982878 }
      ])
    })

    it('should throw "UTXO fetch failed" listing every source when all sources fail', async () => {
      const postStub = sandbox.stub(uut.axios, 'post')
      postStub.withArgs(FREE_BCH_URL).rejects(new Error('Request failed with status code 422'))
      postStub.withArgs(TOKENTIGER_URL).rejects(new Error('tokentiger ECONNRESET'))
      sandbox.stub(uut.axios, 'get').rejects(new Error('fulcrum ECONNREFUSED'))

      try {
        await uut._fetchFundingUtxos(WALLET_ADDRESS)
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.match(err.message, /^UTXO fetch failed:/)
        assert.include(err.message, FREE_BCH_URL)
        assert.include(err.message, '422')
        assert.include(err.message, TOKENTIGER_URL)
        assert.include(err.message, 'ECONNRESET')
        assert.include(err.message, FULCRUM_URL)
        assert.include(err.message, 'ECONNREFUSED')
        assert.isTrue(uut._isTransientUtxoError(err))
      }
    })

    it('should return [] when every source answers validly but empty', async () => {
      const postStub = sandbox.stub(uut.axios, 'post')
      postStub.withArgs(FREE_BCH_URL).resolves(consumerResponse([]))
      postStub.withArgs(TOKENTIGER_URL).resolves(consumerResponse([]))
      sandbox.stub(uut.axios, 'get').resolves({ data: { success: true, utxos: [] } })

      const utxos = await uut._fetchFundingUtxos(WALLET_ADDRESS)

      assert.deepEqual(utxos, [])
    })

    it('should return [] when one source answered empty and the rest failed', async () => {
      const postStub = sandbox.stub(uut.axios, 'post')
      postStub.withArgs(FREE_BCH_URL).resolves(consumerResponse([]))
      postStub.withArgs(TOKENTIGER_URL).rejects(new Error('tokentiger timeout'))
      sandbox.stub(uut.axios, 'get').rejects(new Error('fulcrum ECONNREFUSED'))

      const utxos = await uut._fetchFundingUtxos(WALLET_ADDRESS)

      assert.deepEqual(utxos, [])
    })

    it('should honor a custom X402_UTXO_CONSUMER_URLS source list and fall back to the defaults when unset', async () => {
      uut.config.x402.utxoConsumerUrls = ['https://custom-consumer.example/']
      const postStub = sandbox.stub(uut.axios, 'post').resolves(consumerResponse([
        { height: 1, tx_hash: '77'.repeat(32), tx_pos: 0, value: 1000, isSlp: false }
      ]))
      const getStub = sandbox.stub(uut.axios, 'get')

      const utxos = await uut._fetchFundingUtxos(WALLET_ADDRESS)

      assert.lengthOf(utxos, 1)
      assert.equal(postStub.callCount, 1)
      assert.equal(postStub.firstCall.args[0], 'https://custom-consumer.example/bch/utxos')
      assert.isFalse(getStub.called)

      // Unset / empty config list falls back to the built-in consumer defaults.
      uut.config.x402.utxoConsumerUrls = undefined
      postStub.resetHistory()
      uut.utxoCache.clear()
      await uut._fetchFundingUtxos(WALLET_ADDRESS)
      assert.equal(postStub.firstCall.args[0], 'https://free-bch.fullstack.cash/bch/utxos')
    })

    it('should serve a non-empty snapshot from the short-lived cache (no second fetch)', async () => {
      const postStub = sandbox.stub(uut.axios, 'post').resolves(consumerResponse([
        { height: 1, tx_hash: '88'.repeat(32), tx_pos: 0, value: 1000, isSlp: false }
      ]))

      const first = await uut._fetchFundingUtxos(WALLET_ADDRESS)
      const second = await uut._fetchFundingUtxos(WALLET_ADDRESS)

      assert.equal(postStub.callCount, 1, 'second call within the TTL must hit the cache')
      assert.deepEqual(second, first)
    })

    it('should refetch once the cached snapshot is older than the TTL', async () => {
      const postStub = sandbox.stub(uut.axios, 'post').resolves(consumerResponse([
        { height: 1, tx_hash: '99'.repeat(32), tx_pos: 0, value: 1000, isSlp: false }
      ]))

      await uut._fetchFundingUtxos(WALLET_ADDRESS)
      // Age the cached entry past the 30s TTL.
      const entry = uut.utxoCache.get(WALLET_ADDRESS)
      entry.ts = entry.ts - 60000

      await uut._fetchFundingUtxos(WALLET_ADDRESS)
      assert.equal(postStub.callCount, 2)
    })

    it('should never cache an empty answer (retries must see fresh data)', async () => {
      const postStub = sandbox.stub(uut.axios, 'post')
      postStub.withArgs(FREE_BCH_URL).resolves(consumerResponse([]))
      postStub.withArgs(TOKENTIGER_URL).resolves(consumerResponse([]))
      sandbox.stub(uut.axios, 'get').resolves({ data: { success: true, utxos: [] } })

      await uut._fetchFundingUtxos(WALLET_ADDRESS)
      await uut._fetchFundingUtxos(WALLET_ADDRESS)

      assert.isFalse(uut.utxoCache.has(WALLET_ADDRESS))
      assert.equal(postStub.callCount, 4)
    })
  })

  describe('#_fundBchPayment (transient empty-UTXO retry)', () => {
    const FUNDING_TXID = 'ab'.repeat(32)
    const FUND_ARGS = { address: PAYOUT_ADDRESS, satsRequired: 12000 }
    // The mock wallet's walletInfo.address — the WALLET's own address, which is
    // what the funding UTXOs must be fetched for (NOT the payout address).
    const FUNDING_WALLET_ADDRESS = OTHER_ADDRESS
    const FUNDING_UTXOS = [
      { tx_hash: 'cd'.repeat(32), tx_pos: 0, value: 50000, height: 800000 }
    ]

    beforeEach(() => {
      sandbox.stub(uut, 'sleep').resolves()
      sandbox.stub(uut, '_fetchFundingUtxos').resolves(FUNDING_UTXOS.map(u => ({ ...u })))
      uut.utxoCache.clear()
    })

    it('should fetch UTXOs for the wallet address, not the payout address', async () => {
      sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(FUNDING_TXID)

      await uut._fundBchPayment(FUND_ARGS)

      assert.equal(uut._fetchFundingUtxos.callCount, 1)
      assert.equal(
        uut._fetchFundingUtxos.firstCall.args[0],
        FUNDING_WALLET_ADDRESS,
        'must fetch the wallet\'s own UTXOs (payout address UTXOs would fail script verification)'
      )
      assert.notEqual(uut._fetchFundingUtxos.firstCall.args[0], PAYOUT_ADDRESS)
    })

    it('regression: the injected UTXO store holds the WALLET-address UTXOs, never the payout ones', async () => {
      // Artifact-level check (Block): assert what actually lands in the wallet
      // store before signing, not just the fetch argument — a future refactor
      // that mixes in UTXOs from another address (e.g. the payout address) must
      // fail here.
      const walletUtxos = [
        { tx_hash: 'cd'.repeat(32), tx_pos: 0, value: 50000, height: 800000 }
      ]
      const payoutUtxos = [
        { tx_hash: 'ef'.repeat(32), tx_pos: 1, value: 600, height: 900000 }
      ]
      uut._fetchFundingUtxos.callsFake(async (addr) => {
        if (addr === FUNDING_WALLET_ADDRESS) return walletUtxos.map(u => ({ ...u }))
        if (addr === PAYOUT_ADDRESS) return payoutUtxos.map(u => ({ ...u }))
        return []
      })

      let injectedAtSend
      sandbox.stub(uut.adapters.wallet.bchWallet, 'send').callsFake(async () => {
        injectedAtSend = uut.adapters.wallet.bchWallet.utxos.utxoStore.bchUtxos
        return FUNDING_TXID
      })

      await uut._fundBchPayment(FUND_ARGS)

      assert.deepEqual(
        injectedAtSend,
        walletUtxos,
        'the wallet store must contain exactly the wallet-address UTXO set'
      )
      for (const payoutUtxo of payoutUtxos) {
        assert.notInclude(
          injectedAtSend.map(u => u.tx_hash),
          payoutUtxo.tx_hash,
          'a payout-address UTXO must never be injected into the wallet store'
        )
      }
    })

    it('should populate the wallet UTXO store before send and pass the right outputs', async () => {
      let storeAtSend
      let utxosAtSend
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send')
        .callsFake(async () => {
          storeAtSend = uut.adapters.wallet.bchWallet.utxos.utxoStore
          utxosAtSend = uut.adapters.wallet.bchWallet.utxos.utxoStore.bchUtxos
          return FUNDING_TXID
        })

      const txid = await uut._fundBchPayment(FUND_ARGS)

      assert.equal(txid, FUNDING_TXID)
      assert.equal(sendStub.callCount, 1)
      assert.deepEqual(sendStub.firstCall.args[0], [
        { address: PAYOUT_ADDRESS, amountSat: 12000 }
      ])
      assert.deepEqual(utxosAtSend, FUNDING_UTXOS)
      assert.isObject(storeAtSend)
      assert.isFalse(uut.sleep.called)
    })

    it('should drop the short-lived UTXO snapshot after a successful send', async () => {
      uut.utxoCache.set(FUNDING_WALLET_ADDRESS, {
        utxos: FUNDING_UTXOS.map(u => ({ ...u })),
        ts: Date.now()
      })
      sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(FUNDING_TXID)

      await uut._fundBchPayment(FUND_ARGS)

      assert.isFalse(
        uut.utxoCache.has(FUNDING_WALLET_ADDRESS),
        'spent UTXOs must not stay in the cache'
      )
    })

    it('should drop the cached UTXO snapshot as soon as it is taken for the build', async () => {
      let cacheHasAtSend
      uut.utxoCache.set(FUNDING_WALLET_ADDRESS, {
        utxos: FUNDING_UTXOS.map(u => ({ ...u })),
        ts: Date.now()
      })
      sandbox.stub(uut.adapters.wallet.bchWallet, 'send').callsFake(async () => {
        cacheHasAtSend = uut.utxoCache.has(FUNDING_WALLET_ADDRESS)
        return FUNDING_TXID
      })

      await uut._fundBchPayment(FUND_ARGS)

      assert.isFalse(cacheHasAtSend, 'the snapshot must be dropped before send()')
    })

    it('should serialize concurrent funding calls for the same address', async () => {
      const events = []
      uut._fetchFundingUtxos.callsFake(async () => {
        events.push('fetch')
        return FUNDING_UTXOS.map(u => ({ ...u }))
      })
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send')
      sendStub.onCall(0).callsFake(async () => {
        events.push('send-1-start')
        await new Promise(resolve => setTimeout(resolve, 30))
        events.push('send-1-end')
        return FUNDING_TXID
      })
      sendStub.onCall(1).callsFake(async () => {
        events.push('send-2')
        return FUNDING_TXID
      })

      const [txidA, txidB] = await Promise.all([
        uut._fundBchPayment(FUND_ARGS),
        uut._fundBchPayment(FUND_ARGS)
      ])

      assert.equal(txidA, FUNDING_TXID)
      assert.equal(txidB, FUNDING_TXID)
      assert.equal(sendStub.callCount, 2)
      assert.isBelow(
        events.indexOf('send-1-end'),
        events.lastIndexOf('fetch'),
        'the second claim must not fetch/build until the first funding cycle finishes'
      )
    })

    it('should retry after the transient "UTXO list is empty" error and re-fetch UTXOs', async () => {
      const fetchStub = uut._fetchFundingUtxos
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send')
      sendStub.onCall(0).rejects(new Error('UTXO list is empty'))
      sendStub.onCall(1).resolves(FUNDING_TXID)

      const txid = await uut._fundBchPayment(FUND_ARGS)

      assert.equal(txid, FUNDING_TXID)
      assert.equal(sendStub.callCount, 2)
      assert.deepEqual(sendStub.firstCall.args, [[{ address: PAYOUT_ADDRESS, amountSat: 12000 }]])
      assert.equal(
        fetchStub.callCount,
        2,
        'UTXOs must be re-fetched before every attempt'
      )
      assert.equal(uut.sleep.callCount, 1)
      assert.equal(uut.sleep.firstCall.args[0], 5000)
    })

    it('should also retry the token variant "BCH UTXO list is empty"', async () => {
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send')
      sendStub.onCall(0).rejects(new Error('BCH UTXO list is empty'))
      sendStub.onCall(1).resolves(FUNDING_TXID)

      const txid = await uut._fundBchPayment(FUND_ARGS)

      assert.equal(txid, FUNDING_TXID)
      assert.equal(sendStub.callCount, 2)
      assert.equal(uut.sleep.callCount, 1)
    })

    it('should retry a transient "UTXO fetch failed" error', async () => {
      uut._fetchFundingUtxos.onCall(0).rejects(new Error('UTXO fetch failed: https://free-bch.example/bch/utxos: 422; https://fulcrum.example/v6/fulcrum/utxos/x: ECONNRESET'))
      uut._fetchFundingUtxos.onCall(1).resolves(FUNDING_UTXOS.map(u => ({ ...u })))
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(FUNDING_TXID)

      const txid = await uut._fundBchPayment(FUND_ARGS)

      assert.equal(txid, FUNDING_TXID)
      assert.equal(sendStub.callCount, 1)
      assert.equal(uut._fetchFundingUtxos.callCount, 2)
      assert.equal(uut.sleep.callCount, 1)
    })

    it('should throw "UTXO list is empty" and retry when the fetch returns no UTXOs', async () => {
      uut._fetchFundingUtxos.resolves([])
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(FUNDING_TXID)

      try {
        await uut._fundBchPayment(FUND_ARGS)
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.message, 'UTXO list is empty')
      }

      assert.isFalse(sendStub.called, 'must not call send() with an empty UTXO list')
      assert.equal(uut._fetchFundingUtxos.callCount, 5)
      assert.equal(uut.sleep.callCount, 4)
    })

    it('should not retry non-transient errors (e.g. insufficient balance)', async () => {
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send')
        .rejects(new Error('Insufficient balance'))

      try {
        await uut._fundBchPayment(FUND_ARGS)
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.message, 'Insufficient balance')
      }

      assert.equal(sendStub.callCount, 1, 'must not retry a non-transient error')
      assert.equal(uut._fetchFundingUtxos.callCount, 1)
      assert.isFalse(uut.sleep.called, 'must not back off on a non-transient error')
    })

    it('should throw the last error when the retry attempts are exhausted', async () => {
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send')
        .rejects(new Error('UTXO list is empty'))

      try {
        await uut._fundBchPayment(FUND_ARGS)
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.message, 'UTXO list is empty')
      }

      // Default: 5 attempts (1 try + 4 retries) with 5s / 30s / 90s / 180s backoff.
      assert.equal(sendStub.callCount, 5)
      assert.equal(uut._fetchFundingUtxos.callCount, 5)
      assert.equal(uut.sleep.callCount, 4)
      assert.equal(uut.sleep.getCall(0).args[0], 5000)
      assert.equal(uut.sleep.getCall(1).args[0], 30000)
      assert.equal(uut.sleep.getCall(2).args[0], 90000)
      assert.equal(uut.sleep.getCall(3).args[0], 180000)
    })

    it('should log the final failed attempt so a 422 carries its error text', async () => {
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send')
        .rejects(new Error('UTXO list is empty'))
      const warn = sandbox.stub(console, 'warn')

      try {
        await uut._fundBchPayment(FUND_ARGS)
        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.message, 'UTXO list is empty')
      }

      assert.equal(sendStub.callCount, 5)
      assert.equal(warn.callCount, 5)
      const last = warn.lastCall.args[0]
      assert.include(last, 'attempt 5/5')
      assert.include(last, 'UTXO list is empty')
      assert.include(last, 'attempts exhausted')
    })

    it('should make a single attempt when the send succeeds by default', async () => {
      const sendStub = sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(FUNDING_TXID)

      const txid = await uut._fundBchPayment(FUND_ARGS)

      assert.equal(txid, FUNDING_TXID)
      assert.equal(sendStub.callCount, 1)
      assert.equal(uut._fetchFundingUtxos.callCount, 1)
      assert.isFalse(uut.sleep.called)
    })

    it('should log fetchMs/sendMs timing for a funding attempt', async () => {
      sandbox.stub(uut.adapters.wallet.bchWallet, 'send').resolves(FUNDING_TXID)
      const log = sandbox.stub(console, 'log')

      const txid = await uut._fundBchPayment(FUND_ARGS)

      assert.equal(txid, FUNDING_TXID)
      const line = log.getCalls()
        .map(c => String(c.args[0]))
        .find(msg => msg.includes('[x402] BCH funding timing'))
      assert.isString(line, 'expected a BCH funding timing line')
      assert.include(line, 'ok=true')
      assert.match(line, /fetchMs=\d+/)
      assert.match(line, /sendMs=\d+/)
    })

    it('should honor X402_FUND_RETRY_* env overrides', () => {
      const keys = [
        'X402_FUND_RETRY_ATTEMPTS',
        'X402_FUND_RETRY_BASE_DELAY_MS',
        'X402_FUND_RETRY_MULTIPLIER',
        'X402_FUND_RETRY_MAX_DELAY_MS',
        'X402_FUND_RETRY_DELAYS_MS'
      ]
      const saved = {}
      for (const key of keys) {
        saved[key] = process.env[key]
        delete process.env[key]
      }

      try {
        // Defaults: 5 attempts, delays 5s / 30s / 90s / 180s (~5 min envelope).
        const defaults = uut._getFundRetryConfig()
        assert.equal(defaults.attempts, 5)
        assert.deepEqual(defaults.delaysMs, [5000, 30000, 90000, 180000])
        assert.equal(uut._claimRetryDelay(1, defaults), 5000)
        assert.equal(uut._claimRetryDelay(2, defaults), 30000)
        assert.equal(uut._claimRetryDelay(3, defaults), 90000)
        assert.equal(uut._claimRetryDelay(4, defaults), 180000)

        process.env.X402_FUND_RETRY_ATTEMPTS = '2'
        process.env.X402_FUND_RETRY_BASE_DELAY_MS = '100'
        process.env.X402_FUND_RETRY_MULTIPLIER = '2'
        process.env.X402_FUND_RETRY_MAX_DELAY_MS = '150'
        const envCfg = uut._getFundRetryConfig()
        assert.equal(envCfg.attempts, 2)
        assert.equal(envCfg.delaysMs, null)
        assert.equal(uut._claimRetryDelay(1, envCfg), 100)
        assert.equal(uut._claimRetryDelay(2, envCfg), 150)

        process.env.X402_FUND_RETRY_DELAYS_MS = '7, 9'
        const explicit = uut._getFundRetryConfig()
        assert.deepEqual(explicit.delaysMs, [7, 9])
        assert.equal(uut._claimRetryDelay(1, explicit), 7)
        assert.equal(uut._claimRetryDelay(2, explicit), 9)
      } finally {
        for (const key of keys) {
          if (saved[key] === undefined) {
            delete process.env[key]
          } else {
            process.env[key] = saved[key]
          }
        }
      }
    })
  })
})
