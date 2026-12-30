/*
  Unit tests for the tiered thin-proxy download use case
  (IpfsUseCases.downloadFile).

  Tiers under test:
    1. local Helia node (helia.fs.ls / helia.fs.cat)
    2. pin-service (GET {pinServiceUrl}/ipfs/download-cid/:cid)
    3. Lighthouse gateway (GET {lighthouseGatewayUrl}/ipfs/:cid)
*/

// Public npm libraries
import { Readable } from 'stream'
import { assert } from 'chai'
import sinon from 'sinon'

// Local support libraries
import adapters from '../mocks/adapters/index.js'

// Unit under test (uut)
import IpfsUseCase from '../../../src/use-cases/ipfs-use-cases.js'

const CIDV0 = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'
const CIDV1 = 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m'
const PIN_URL = 'https://pin.example.com'
const LIGHTHOUSE_URL = 'https://gateway.lighthouse.storage'

function notFoundError () {
  const err = new Error('Request failed with status code 404')
  err.response = { status: 404 }
  return err
}

function upstreamError (status, message) {
  const err = new Error(message || `Request failed with status code ${status}`)
  err.response = { status }
  return err
}

function makeHelia ({ ls, cat, has } = {}) {
  const helia = {
    fs: {
      // Default: the CID is not present locally.
      ls: ls || async function * () { throw new Error('not found locally') },
      cat: cat || function () { throw new Error('cat should not have been called') }
    }
  }
  if (has) helia.blockstore = { has }
  return helia
}

function makeUut (helia) {
  const localAdapters = {
    ipfs: { ipfs: helia },
    localdb: adapters.localdb,
    wallet: adapters.wallet
  }
  const uut = new IpfsUseCase({ adapters: localAdapters })
  uut.config.pinServiceUrl = PIN_URL
  uut.config.lighthouseGatewayUrl = LIGHTHOUSE_URL
  return uut
}

async function streamToBuffer (stream) {
  const chunks = []
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

describe('#ipfs-use-case downloadFile', () => {
  let sandbox

  beforeEach(() => {
    sandbox = sinon.createSandbox()
  })

  afterEach(() => {
    sandbox.restore()
  })

  describe('#CID validation', () => {
    const invalidCids = [
      'not-a-cid',
      '../etc/passwd',
      'http://evil.example/ipfs/foo',
      'QmTooShort',
      'b' + 'a'.repeat(20)
    ]

    invalidCids.forEach(cid => {
      it(`throws a 400 before any fetch for invalid CID "${cid}"`, async () => {
        const uut = makeUut(makeHelia())
        const lsStub = sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'ls')
        const getStub = sandbox.stub(uut.axios, 'get')

        try {
          await uut.downloadFile({ cid })
          assert.fail('Unexpected result')
        } catch (err) {
          assert.equal(err.status, 400)
          assert.include(err.message, 'Invalid CID')
          assert.isFalse(lsStub.called)
          assert.isFalse(getStub.called)
        }
      })
    })

    it('accepts a CIDv0', async () => {
      const ls = async function * () {
        yield { name: CIDV0, path: CIDV0, cid: 'child' }
      }
      const catCalls = []
      const cat = (fullCid) => {
        catCalls.push(fullCid)
        return Readable.from([Buffer.from('v0 bytes')])
      }
      const uut = makeUut(makeHelia({ ls, cat }))

      const result = await uut.downloadFile({ cid: CIDV0 })

      assert.equal(result.filename, CIDV0)
      assert.deepEqual(catCalls, [CIDV0])
      assert.equal((await streamToBuffer(result.readStream)).toString(), 'v0 bytes')
    })
  })

  describe('Tier 1: local Helia node', () => {
    it('serves the file from the local node, streamed without buffering', async () => {
      const ls = async function * () {
        yield { name: 'hello.txt', path: `${CIDV1}/hello.txt`, cid: 'child-cid' }
      }
      const catCalls = []
      const cat = (fullCid) => {
        catCalls.push(fullCid)
        return (async function * () {
          yield Buffer.from('hello ')
          yield Buffer.from('world')
        })()
      }
      const hasStub = sandbox.stub().resolves(true)
      const uut = makeUut(makeHelia({ ls, cat, has: hasStub }))
      const getStub = sandbox.stub(uut.axios, 'get')

      const result = await uut.downloadFile({ cid: CIDV1 })

      assert.equal(result.filename, 'hello.txt')
      assert.isTrue(hasStub.calledOnce)
      assert.deepEqual(catCalls, [`${CIDV1}/hello.txt`])
      assert.isTrue(getStub.notCalled, 'upstream tiers must not be called')
      assert.equal((await streamToBuffer(result.readStream)).toString(), 'hello world')
    })

    it('uses the :name segment for the local file path when provided', async () => {
      const ls = async function * () {
        yield { name: 'wrapped.txt', path: `${CIDV1}/wrapped.txt`, cid: 'child-cid' }
      }
      const catCalls = []
      const cat = (fullCid) => {
        catCalls.push(fullCid)
        return Readable.from([Buffer.from('named bytes')])
      }
      const uut = makeUut(makeHelia({ ls, cat }))
      sandbox.stub(uut.axios, 'get')

      const result = await uut.downloadFile({ cid: CIDV1, name: 'other.txt' })

      assert.equal(result.filename, 'other.txt')
      assert.deepEqual(catCalls, [`${CIDV1}/other.txt`])
      assert.equal((await streamToBuffer(result.readStream)).toString(), 'named bytes')
    })

    it('falls through to the pin-service when the CID is absent locally', async () => {
      // blockstore.has() returns false: local miss.
      const hasStub = sandbox.stub().resolves(false)
      const uut = makeUut(makeHelia({ has: hasStub }))
      const pinStream = Readable.from([Buffer.from('from pin-service')])
      const getStub = sandbox.stub(uut.axios, 'get').resolves({
        status: 200,
        data: pinStream
      })

      const result = await uut.downloadFile({ cid: CIDV1 })

      assert.equal(result.filename, CIDV1)
      assert.strictEqual(result.readStream, pinStream)
      assert.isTrue(getStub.calledOnce)
      assert.equal(getStub.firstCall.args[0], `${PIN_URL}/ipfs/download-cid/${CIDV1}`)
      assert.equal((await streamToBuffer(result.readStream)).toString(), 'from pin-service')
    })

    it('falls through when helia.fs.ls() throws', async () => {
      const uut = makeUut(makeHelia())
      const pinStream = Readable.from([Buffer.from('pin bytes')])
      const getStub = sandbox.stub(uut.axios, 'get').resolves({
        status: 200,
        data: pinStream
      })

      const result = await uut.downloadFile({ cid: CIDV1 })

      assert.strictEqual(result.readStream, pinStream)
      assert.isTrue(getStub.calledOnce)
    })
  })

  describe('Tier 2: pin-service download-cid', () => {
    it('streams from {pinServiceUrl}/ipfs/download-cid/:cid', async () => {
      const uut = makeUut(makeHelia())
      const pinStream = Readable.from([Buffer.from('aged-out file')])
      const getStub = sandbox.stub(uut.axios, 'get').resolves({
        status: 200,
        data: pinStream
      })

      const result = await uut.downloadFile({ cid: CIDV1, name: 'file.bin' })

      assert.equal(result.filename, 'file.bin')
      assert.strictEqual(result.readStream, pinStream)
      assert.isTrue(getStub.calledOnce)
      const [url, opts] = getStub.firstCall.args
      assert.equal(url, `${PIN_URL}/ipfs/download-cid/${CIDV1}`)
      assert.equal(opts.responseType, 'stream')
      assert.equal(opts.timeout, 30000)
    })

    it('treats a pin-service 403 as a miss and falls through to Lighthouse', async () => {
      const uut = makeUut(makeHelia())
      const lhStream = Readable.from([Buffer.from('lh fallback bytes')])
      const getStub = sandbox.stub(uut.axios, 'get')
      getStub.onFirstCall().rejects(upstreamError(403))
      getStub.onSecondCall().resolves({ status: 200, data: lhStream })

      const result = await uut.downloadFile({ cid: CIDV1 })

      assert.strictEqual(result.readStream, lhStream)
      assert.equal(getStub.callCount, 2)
      assert.equal(getStub.firstCall.args[0], `${PIN_URL}/ipfs/download-cid/${CIDV1}`)
      assert.equal(getStub.secondCall.args[0], `${LIGHTHOUSE_URL}/ipfs/${CIDV1}`)
      assert.equal((await streamToBuffer(result.readStream)).toString(), 'lh fallback bytes')
    })

    it('treats a pin-service 500 as a miss and falls through to Lighthouse', async () => {
      const uut = makeUut(makeHelia())
      const lhStream = Readable.from([Buffer.from('after 500')])
      const getStub = sandbox.stub(uut.axios, 'get')
      getStub.onFirstCall().rejects(upstreamError(500, 'pin-service exploded'))
      getStub.onSecondCall().resolves({ status: 200, data: lhStream })

      const result = await uut.downloadFile({ cid: CIDV1 })

      assert.strictEqual(result.readStream, lhStream)
      assert.equal(getStub.callCount, 2)
      assert.equal(getStub.secondCall.args[0], `${LIGHTHOUSE_URL}/ipfs/${CIDV1}`)
    })

    it('treats a resolved non-2xx status from the pin-service as a miss', async () => {
      const uut = makeUut(makeHelia())
      const lhStream = Readable.from([Buffer.from('lh after 403 status')])
      const getStub = sandbox.stub(uut.axios, 'get')
      getStub.onFirstCall().resolves({ status: 403, data: null })
      getStub.onSecondCall().resolves({ status: 200, data: lhStream })

      const result = await uut.downloadFile({ cid: CIDV1 })

      assert.strictEqual(result.readStream, lhStream)
      assert.equal(getStub.callCount, 2)
    })

    it('treats a 200 + text/html SPA catch-all page as a miss and falls through to Lighthouse', async () => {
      const uut = makeUut(makeHelia())
      const htmlBody = Readable.from([Buffer.from('<html>catch-all</html>')])
      const lhStream = Readable.from([Buffer.from('real bytes')])
      const getStub = sandbox.stub(uut.axios, 'get')
      getStub.onFirstCall().resolves({
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        data: htmlBody
      })
      getStub.onSecondCall().resolves({ status: 200, data: lhStream })

      const result = await uut.downloadFile({ cid: CIDV1 })

      assert.strictEqual(result.readStream, lhStream)
      assert.equal(getStub.callCount, 2)
      assert.equal(getStub.firstCall.args[0], `${PIN_URL}/ipfs/download-cid/${CIDV1}`)
      assert.equal(getStub.secondCall.args[0], `${LIGHTHOUSE_URL}/ipfs/${CIDV1}`)
      assert.equal((await streamToBuffer(result.readStream)).toString(), 'real bytes')
    })

    it('yields a 404 when pin-service serves 200 + text/html and Lighthouse misses', async () => {
      const uut = makeUut(makeHelia())
      const getStub = sandbox.stub(uut.axios, 'get')
      getStub.onFirstCall().resolves({
        status: 200,
        headers: { 'content-type': 'TEXT/HTML' },
        data: Readable.from([Buffer.from('<html>catch-all</html>')])
      })
      getStub.onSecondCall().rejects(notFoundError())

      try {
        await uut.downloadFile({ cid: CIDV1 })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 404)
        assert.include(err.message, `No file found for CID ${CIDV1}`)
        assert.equal(getStub.callCount, 2)
      }
    })

    it('treats a non-stream pin-service body as a miss and falls through to Lighthouse', async () => {
      const uut = makeUut(makeHelia())
      const lhStream = Readable.from([Buffer.from('lh after non-stream')])
      const getStub = sandbox.stub(uut.axios, 'get')
      getStub.onFirstCall().resolves({
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
        data: 'a buffered string, not a stream'
      })
      getStub.onSecondCall().resolves({ status: 200, data: lhStream })

      const result = await uut.downloadFile({ cid: CIDV1 })

      assert.strictEqual(result.readStream, lhStream)
      assert.equal(getStub.callCount, 2)
    })
  })

  describe('Tier 3: Lighthouse gateway', () => {
    it('falls back to Lighthouse when the pin-service returns 404', async () => {
      const uut = makeUut(makeHelia())
      const lhStream = Readable.from([Buffer.from('lighthouse bytes')])
      const getStub = sandbox.stub(uut.axios, 'get')
      getStub.onFirstCall().rejects(notFoundError())
      getStub.onSecondCall().resolves({ status: 200, data: lhStream })

      const result = await uut.downloadFile({ cid: CIDV1 })

      assert.strictEqual(result.readStream, lhStream)
      assert.equal(result.filename, CIDV1)
      assert.equal(getStub.callCount, 2)
      assert.equal(getStub.firstCall.args[0], `${PIN_URL}/ipfs/download-cid/${CIDV1}`)
      assert.equal(getStub.secondCall.args[0], `${LIGHTHOUSE_URL}/ipfs/${CIDV1}`)
      assert.equal(getStub.secondCall.args[1].responseType, 'stream')
      assert.equal(getStub.secondCall.args[1].timeout, 30000)
    })

    it('skips the pin-service tier when pinServiceUrl is not configured', async () => {
      const uut = makeUut(makeHelia())
      uut.config.pinServiceUrl = ''
      const lhStream = Readable.from([Buffer.from('lh only')])
      const getStub = sandbox.stub(uut.axios, 'get').resolves({
        status: 200,
        data: lhStream
      })

      const result = await uut.downloadFile({ cid: CIDV1 })

      assert.strictEqual(result.readStream, lhStream)
      assert.isTrue(getStub.calledOnce)
      assert.equal(getStub.firstCall.args[0], `${LIGHTHOUSE_URL}/ipfs/${CIDV1}`)
    })

    it('honors a custom lighthouseGatewayUrl (trailing slash stripped)', async () => {
      const uut = makeUut(makeHelia())
      uut.config.lighthouseGatewayUrl = 'https://lh.example.com/'
      const lhStream = Readable.from([Buffer.from('custom lh')])
      const getStub = sandbox.stub(uut.axios, 'get')
      getStub.onFirstCall().rejects(notFoundError())
      getStub.onSecondCall().resolves({ status: 200, data: lhStream })

      await uut.downloadFile({ cid: CIDV1 })

      assert.equal(getStub.secondCall.args[0], `https://lh.example.com/ipfs/${CIDV1}`)
    })

    it('treats a Lighthouse 403 as a miss and yields a clean 404 (no propagation)', async () => {
      const uut = makeUut(makeHelia())
      const getStub = sandbox.stub(uut.axios, 'get')
      getStub.onFirstCall().rejects(upstreamError(403))
      getStub.onSecondCall().rejects(upstreamError(403))

      try {
        await uut.downloadFile({ cid: CIDV1 })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 404)
        assert.include(err.message, `No file found for CID ${CIDV1}`)
        assert.notInclude(err.message, 'Request failed with status code')
        assert.equal(getStub.callCount, 2)
      }
    })

    it('treats a non-404 Lighthouse error as a miss (clean 404 overall)', async () => {
      const uut = makeUut(makeHelia())
      const lhErr = new Error('gateway timeout')
      lhErr.response = { status: 504 }
      const getStub = sandbox.stub(uut.axios, 'get')
      getStub.onFirstCall().rejects(notFoundError())
      getStub.onSecondCall().rejects(lhErr)

      try {
        await uut.downloadFile({ cid: CIDV1 })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 404)
        assert.include(err.message, `No file found for CID ${CIDV1}`)
        assert.equal(getStub.callCount, 2)
      }
    })

    it('treats a Lighthouse 200 + text/html body as a miss (404 overall)', async () => {
      const uut = makeUut(makeHelia())
      const getStub = sandbox.stub(uut.axios, 'get')
      getStub.onFirstCall().rejects(notFoundError())
      getStub.onSecondCall().resolves({
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        data: Readable.from([Buffer.from('<html>catch-all</html>')])
      })

      try {
        await uut.downloadFile({ cid: CIDV1 })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 404)
        assert.include(err.message, `No file found for CID ${CIDV1}`)
        assert.equal(getStub.callCount, 2)
      }
    })

    it('treats a non-stream Lighthouse body as a miss (clean 404 overall)', async () => {
      const uut = makeUut(makeHelia())
      const getStub = sandbox.stub(uut.axios, 'get')
      getStub.onFirstCall().rejects(notFoundError())
      getStub.onSecondCall().resolves({
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
        data: { not: 'a stream' }
      })

      try {
        await uut.downloadFile({ cid: CIDV1 })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 404)
        assert.include(err.message, `No file found for CID ${CIDV1}`)
        assert.equal(getStub.callCount, 2)
      }
    })
  })

  describe('all tiers miss', () => {
    it('throws a 404 plain message when every tier misses', async () => {
      const uut = makeUut(makeHelia())
      const getStub = sandbox.stub(uut.axios, 'get')
      getStub.onFirstCall().rejects(notFoundError())
      getStub.onSecondCall().rejects(notFoundError())

      try {
        await uut.downloadFile({ cid: CIDV1 })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 404)
        assert.include(err.message, `No file found for CID ${CIDV1}`)
        assert.equal(getStub.callCount, 2)
      }
    })

    it('treats a resolved 404 status from the pin-service as a miss', async () => {
      const uut = makeUut(makeHelia())
      const lhStream = Readable.from([Buffer.from('lh bytes')])
      const getStub = sandbox.stub(uut.axios, 'get')
      getStub.onFirstCall().resolves({ status: 404, data: null })
      getStub.onSecondCall().resolves({ status: 200, data: lhStream })

      const result = await uut.downloadFile({ cid: CIDV1 })

      assert.strictEqual(result.readStream, lhStream)
      assert.equal(getStub.callCount, 2)
    })
  })

  describe('#filename resolution', () => {
    it('prefers a tracked uploaded filename over the :name segment', async () => {
      const ls = async function * () {
        yield { name: 'ignored.txt', path: `${CIDV1}/ignored.txt`, cid: 'child' }
      }
      const cat = () => Readable.from([Buffer.from('tracked')])
      const uut = makeUut(makeHelia({ ls, cat }))
      sandbox.stub(uut.axios, 'get')
      uut.cids.push({ cid: CIDV1, timestamp: new Date().toISOString(), filename: 'uploaded.pdf' })

      const result = await uut.downloadFile({ cid: CIDV1, name: 'route.pdf' })

      assert.equal(result.filename, 'uploaded.pdf')
    })

    it('strips directory components and quotes from the :name segment', async () => {
      const uut = makeUut(makeHelia())
      const lhStream = Readable.from([Buffer.from('lh bytes')])
      const getStub = sandbox.stub(uut.axios, 'get').resolves({
        status: 200,
        data: lhStream
      })

      const result = await uut.downloadFile({ cid: CIDV1, name: '../../ev"il.txt' })

      assert.equal(result.filename, 'evil.txt')
      assert.isTrue(getStub.calledOnce)
    })

    it('defaults to the :name segment when no local file is found', async () => {
      const uut = makeUut(makeHelia())
      sandbox.stub(uut.axios, 'get').resolves({
        status: 200,
        data: Readable.from([Buffer.from('x')])
      })

      const result = await uut.downloadFile({ cid: CIDV1, name: 'report.pdf' })

      assert.equal(result.filename, 'report.pdf')
    })

    it('defaults to the CID string when there is no name or metadata', async () => {
      const uut = makeUut(makeHelia())
      sandbox.stub(uut.axios, 'get').resolves({
        status: 200,
        data: Readable.from([Buffer.from('x')])
      })

      const result = await uut.downloadFile({ cid: CIDV1 })

      assert.equal(result.filename, CIDV1)
    })
  })
})
