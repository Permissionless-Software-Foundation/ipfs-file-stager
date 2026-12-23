/*
  Unit tests for the index.js file that aggregates all use-cases.
*/

// Public npm libraries
import { assert } from 'chai'

import sinon from 'sinon'

// Local support libraries
// const testUtils = require('../../utils/test-utils')

// Unit under test (uut)
import UseCases from '../../../src/use-cases/index.js'

import adapters from '../mocks/adapters/index.js'

describe('#use-cases', () => {
  let uut
  let sandbox

  before(async () => {
    // Delete all previous users in the database.
    // await testUtils.deleteAllUsers()
  })

  beforeEach(() => {
    sandbox = sinon.createSandbox()
    adapters.localdb.X402Settlement._reset()

    uut = new UseCases({ adapters })
  })

  afterEach(() => sandbox.restore())

  describe('#constructor', () => {
    it('should throw an error if adapters are not passed in', () => {
      try {
        uut = new UseCases()

        assert.fail('Unexpected code path')

        // This is here to prevent the linter from complaining.
        assert.isOk(uut)
      } catch (err) {
        assert.include(
          err.message,
          'Instance of adapters must be passed in when instantiating Use Cases library.'
        )
      }
    })

    it('wires the x402 claim runner into the ipfs use cases', () => {
      assert.isObject(uut.x402ClaimRunner)
      assert.strictEqual(uut.ipfs.claimRunner, uut.x402ClaimRunner)
      assert.strictEqual(uut.x402ClaimRunner.ipfs, uut.ipfs)
      assert.strictEqual(uut.x402ClaimRunner.settlementLedger, uut.settlementLedger)
    })

    it('uses an injected claim runner when supplied', () => {
      const injected = { recoverPending: async () => ({}) }
      const custom = new UseCases({ adapters, claimRunner: injected })
      assert.strictEqual(custom.x402ClaimRunner, injected)
      assert.strictEqual(custom.ipfs.claimRunner, injected)
    })
  })

  describe('#start', () => {
    it('should initialize async use cases', async () => {
      const result = await uut.start()

      assert.equal(result, true)
    })

    it('runs boot recovery for pending x402 claims on start', async () => {
      sandbox.stub(uut.x402ClaimRunner, 'recoverPending').resolves({
        scanned: 0,
        resumed: 0,
        failed: 0,
        adopted: 0,
        skipped: 0
      })

      await uut.start()

      assert.isTrue(uut.x402ClaimRunner.recoverPending.calledOnce)
    })

    it('does not fail startup when boot recovery throws', async () => {
      sandbox.stub(uut.x402ClaimRunner, 'recoverPending').rejects(new Error('recovery boom'))

      const result = await uut.start()

      assert.equal(result, true)
    })
  })
})
