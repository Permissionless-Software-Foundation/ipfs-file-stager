/*
  Unit tests for the REST API handler for the /ipfs endpoints.
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'

// Local support libraries
import adapters from '../../../mocks/adapters/index.js'
import UseCasesMock from '../../../mocks/use-cases/index.js'
import IpfsRouter from '../../../../../src/controllers/rest-api/ipfs/index.js'
// const app = require('../../../mocks/app-mock')

let uut
let sandbox
// let ctx

// const mockContext = require('../../../../unit/mocks/ctx-mock').context

describe('#IPFS-REST-Router', () => {
  // const testUser = {}

  beforeEach(() => {
    const useCases = new UseCasesMock()
    uut = new IpfsRouter({ adapters, useCases })

    sandbox = sinon.createSandbox()

    // Mock the context object.
    // ctx = mockContext()
  })

  afterEach(() => sandbox.restore())

  describe('#constructor', () => {
    it('should throw an error if adapters are not passed in', () => {
      try {
        uut = new IpfsRouter()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Adapters library required when instantiating IPFS REST Controller.'
        )
      }
    })

    it('should throw an error if useCases are not passed in', () => {
      try {
        uut = new IpfsRouter({ adapters })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Use Cases library required when instantiating IPFS REST Controller.'
        )
      }
    })
  })

  describe('#attach', () => {
    it('should throw an error if app is not passed in.', () => {
      try {
        uut.attach()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Must pass app object when attaching REST API controllers.'
        )
      }
    })

    it('should register GET /ipfs/claim-status/:cid', () => {
      const app = { use: () => {} }
      uut.attach(app)

      const layer = uut.router.stack.find(
        l => l.path === '/ipfs/claim-status/:cid' && l.methods.includes('GET')
      )
      assert.isOk(layer, 'claim-status route must be registered')
    })

    it('should register GET /ipfs/pin-by-payment/:txid', () => {
      const app = { use: () => {} }
      uut.attach(app)

      const layer = uut.router.stack.find(
        l => l.path === '/ipfs/pin-by-payment/:txid' && l.methods.includes('GET')
      )
      assert.isOk(layer, 'pin-by-payment route must be registered')
    })

    it('should register the free download routes', () => {
      const app = { use: () => {} }
      uut.attach(app)

      const cidRoute = uut.router.stack.find(
        l => l.path === '/ipfs/download/:cid' && l.methods.includes('GET')
      )
      assert.isOk(cidRoute, 'GET /ipfs/download/:cid must be registered')

      const nameRoute = uut.router.stack.find(
        l => l.path === '/ipfs/download/:cid/:name' && l.methods.includes('GET')
      )
      assert.isOk(nameRoute, 'GET /ipfs/download/:cid/:name must be registered')
    })
  })
})
