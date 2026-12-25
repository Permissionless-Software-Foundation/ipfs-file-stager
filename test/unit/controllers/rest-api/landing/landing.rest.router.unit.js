/*
  Unit tests for the REST API router for the root landing page,
  /robots.txt, and /sitemap.xml.
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'

// Local support libraries
import adapters from '../../../mocks/adapters/index.js'
import UseCasesMock from '../../../mocks/use-cases/index.js'

import LandingRouter from '../../../../../src/controllers/rest-api/landing/index.js'

let uut
let sandbox

describe('#Landing-REST-Router', () => {
  beforeEach(() => {
    const useCases = new UseCasesMock()
    uut = new LandingRouter({ adapters, useCases })

    sandbox = sinon.createSandbox()
  })

  afterEach(() => sandbox.restore())

  describe('#constructor', () => {
    it('should throw an error if adapters are not passed in', () => {
      try {
        uut = new LandingRouter()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Adapters library required when instantiating Landing REST Controller.'
        )
      }
    })

    it('should throw an error if useCases are not passed in', () => {
      try {
        uut = new LandingRouter({ adapters })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Use Cases library required when instantiating Landing REST Controller.'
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

    it('should attach the three root routes', () => {
      const app = { use: sinon.spy() }
      uut.attach(app)

      const routes = uut.router.stack.map(layer => ({
        path: layer.path,
        methods: layer.methods
      }))

      assert.deepInclude(routes, { path: '/', methods: ['HEAD', 'GET'] })
      assert.deepInclude(routes, {
        path: '/robots.txt',
        methods: ['HEAD', 'GET']
      })
      assert.deepInclude(routes, {
        path: '/sitemap.xml',
        methods: ['HEAD', 'GET']
      })
      assert.equal(routes.length, 3)
    })
  })
})
