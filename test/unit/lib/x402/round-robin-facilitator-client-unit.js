/* eslint-env mocha */
import { assert } from 'chai'
import { RoundRobinFacilitatorClient } from '../../../../src/lib/x402/round-robin-facilitator-client.js'
import { getPaymentFacilitator, resetPaymentFacilitatorRegistry } from '../../../../src/lib/x402/facilitator-attribution.js'

function makeEntry (name, handlers = {}) {
  return {
    key: name.toLowerCase(),
    name,
    url: `https://${name.toLowerCase()}.example.com`,
    client: {
      getSupported: handlers.getSupported || (async () => ({
        kinds: [{ x402Version: 2, network: 'eip155:8453', scheme: 'exact' }],
        extensions: [],
        signers: {}
      })),
      verify: handlers.verify || (async () => ({ isValid: true })),
      settle: handlers.settle || (async () => ({ success: true, transaction: `${name}-tx` }))
    }
  }
}

describe('#round-robin-facilitator-client', () => {
  it('rejects non-array or empty entries', () => {
    try {
      // eslint-disable-next-line no-new
      new RoundRobinFacilitatorClient()
      assert.fail('expected throw')
    } catch (e) {
      assert.include(e.message, 'at least one facilitator')
    }
    try {
      // eslint-disable-next-line no-new
      new RoundRobinFacilitatorClient([])
      assert.fail('expected throw')
    } catch (e) {
      assert.include(e.message, 'at least one facilitator')
    }
  })

  it('throws the last error when every verify() fails', async () => {
    const uut = new RoundRobinFacilitatorClient([
      makeEntry('A', { verify: async () => { throw new Error('a') } }),
      makeEntry('B', { verify: async () => { throw new Error('b') } })
    ])
    try {
      await uut.verify({ x402Version: 2 }, { network: 'n', scheme: 's' })
      assert.fail('expected throw')
    } catch (e) {
      assert.equal(e.message, 'b')
    }
  })

  it('rotates settle winner across facilitators', async () => {
    const uut = new RoundRobinFacilitatorClient([
      makeEntry('CDP'),
      makeEntry('Dexter'),
      makeEntry('PayAI')
    ])

    const paymentPayload = { x402Version: 2 }
    const paymentRequirements = { network: 'eip155:8453', scheme: 'exact' }

    const first = await uut.settle(paymentPayload, paymentRequirements)
    const second = await uut.settle(paymentPayload, paymentRequirements)
    const third = await uut.settle(paymentPayload, paymentRequirements)

    assert.equal(first.transaction, 'CDP-tx')
    assert.equal(second.transaction, 'Dexter-tx')
    assert.equal(third.transaction, 'PayAI-tx')
  })

  it('fails over when selected facilitator fails settle', async () => {
    let cdpCalls = 0
    const uut = new RoundRobinFacilitatorClient([
      makeEntry('CDP', {
        settle: async () => {
          cdpCalls++
          throw new Error('cdp settle failed')
        }
      }),
      makeEntry('Dexter'),
      makeEntry('PayAI')
    ])

    const paymentPayload = { x402Version: 2 }
    const paymentRequirements = { network: 'eip155:8453', scheme: 'exact' }

    const first = await uut.settle(paymentPayload, paymentRequirements)
    const second = await uut.settle(paymentPayload, paymentRequirements)

    assert.equal(cdpCalls, 1)
    assert.equal(first.transaction, 'Dexter-tx')
    assert.equal(second.transaction, 'PayAI-tx')
  })

  it('throws an aggregate error after all settle attempts fail', async () => {
    const uut = new RoundRobinFacilitatorClient([
      makeEntry('CDP', { settle: async () => { throw new Error('down') } }),
      makeEntry('Dexter', { settle: async () => { throw new Error('down') } })
    ])

    try {
      await uut.settle(
        { x402Version: 2 },
        { network: 'eip155:8453', scheme: 'exact' }
      )
      assert.fail('Expected settle() to throw')
    } catch (err) {
      assert.include(err.message, 'All facilitators failed settle()')
      assert.include(err.message, 'CDP')
      assert.include(err.message, 'Dexter')
    }
  })

  it('uses precedence/fallback behavior for verify', async () => {
    let cdpCalls = 0
    let dexterCalls = 0
    const uut = new RoundRobinFacilitatorClient([
      makeEntry('CDP', {
        verify: async () => {
          cdpCalls++
          throw new Error('bad verify')
        }
      }),
      makeEntry('Dexter', {
        verify: async () => {
          dexterCalls++
          return { isValid: true, payer: '0x123' }
        }
      })
    ])

    const result = await uut.verify(
      { x402Version: 2 },
      { network: 'eip155:8453', scheme: 'exact' }
    )

    assert.equal(cdpCalls, 1)
    assert.equal(dexterCalls, 1)
    assert.equal(result.payer, '0x123')
  })

  it('tolerates missing kinds and skips non-array signers in getSupported', async () => {
    const uut = new RoundRobinFacilitatorClient([
      makeEntry('A', {
        getSupported: async () => ({
          kinds: undefined,
          extensions: [],
          signers: { 'eip155:8453': 'not-array' }
        })
      })
    ])
    const s = await uut.getSupported()
    assert.deepEqual(s.kinds, [])
  })

  it('merges and deduplicates getSupported data', async () => {
    const uut = new RoundRobinFacilitatorClient([
      makeEntry('CDP', {
        getSupported: async () => ({
          kinds: [{ x402Version: 2, network: 'eip155:8453', scheme: 'exact' }],
          extensions: [{ key: 'bazaar' }],
          signers: { 'eip155:8453': ['0xaaa'] }
        })
      }),
      makeEntry('Dexter', {
        getSupported: async () => ({
          kinds: [
            { x402Version: 2, network: 'eip155:8453', scheme: 'exact' },
            { x402Version: 2, network: 'eip155:84532', scheme: 'exact' }
          ],
          extensions: [{ key: 'bazaar' }, { key: 'other' }],
          signers: { 'eip155:8453': ['0xaaa', '0xbbb'] }
        })
      })
    ])

    const supported = await uut.getSupported()
    assert.lengthOf(supported.kinds, 2)
    assert.lengthOf(supported.extensions, 2)
    assert.deepEqual(supported.signers['eip155:8453'], ['0xaaa', '0xbbb'])
  })

  describe('hardening', () => {
    const REQ = { network: 'eip155:8453', scheme: 'exact' }
    const PAY = { x402Version: 2 }

    afterEach(() => {
      resetPaymentFacilitatorRegistry()
    })

    it('cooldowns a failing facilitator with exponential backoff and skips it until expiry', async () => {
      let now = 1000000
      let cdpCalls = 0

      const uut = new RoundRobinFacilitatorClient([
        makeEntry('CDP', {
          verify: async () => {
            cdpCalls++
            throw new Error('cdp down')
          }
        }),
        makeEntry('Dexter')
      ], {
        nowFn: () => now,
        cooldownBaseMs: 30000,
        cooldownMaxMs: 120000
      })

      // First failure: 30s cooldown.
      const r1 = await uut.verify(PAY, REQ)
      assert.equal(r1.isValid, true)
      assert.equal(cdpCalls, 1)
      assert.isFalse(uut.health.isHealthy('cdp'))
      assert.equal(uut.health.getState('cdp').lastCooldownMs, 30000)

      // Still cooling down: CDP is skipped.
      await uut.verify(PAY, REQ)
      assert.equal(cdpCalls, 1)

      now += 29999
      await uut.verify(PAY, REQ)
      assert.equal(cdpCalls, 1)

      // Cooldown expired: CDP is tried again, second consecutive failure => 60s.
      now += 2
      await uut.verify(PAY, REQ)
      assert.equal(cdpCalls, 2)
      assert.equal(uut.health.getState('cdp').lastCooldownMs, 60000)

      now += 59999
      await uut.verify(PAY, REQ)
      assert.equal(cdpCalls, 2)

      // Third consecutive failure => 120s, and a fourth stays capped at 120s.
      now += 2
      await uut.verify(PAY, REQ)
      assert.equal(cdpCalls, 3)
      assert.equal(uut.health.getState('cdp').lastCooldownMs, 120000)

      now += 120001
      await uut.verify(PAY, REQ)
      assert.equal(cdpCalls, 4)
      assert.equal(uut.health.getState('cdp').lastCooldownMs, 120000)

      // A successful call resets the health state.
      uut.health.recordSuccess('cdp')
      assert.equal(uut.health.getState('cdp').consecutiveFailures, 0)
      assert.isTrue(uut.health.isHealthy('cdp'))
    })

    it('fails fast when every facilitator is cooling down', async () => {
      let now = 5000
      const uut = new RoundRobinFacilitatorClient([
        makeEntry('Only', { verify: async () => { throw new Error('down') } })
      ], { nowFn: () => now, cooldownBaseMs: 30000 })

      try {
        await uut.verify(PAY, REQ)
        assert.fail('expected throw')
      } catch (err) {
        assert.equal(err.message, 'down')
      }

      try {
        await uut.verify(PAY, REQ)
        assert.fail('expected throw')
      } catch (err) {
        assert.equal(err.code, 'X402_ALL_FACILITATORS_UNHEALTHY')
        assert.include(err.message, 'unhealthy/cooling down')
        assert.include(err.message, 'Only')
      }

      // After cooldown expiry it is tried again.
      now += 30001
      try {
        await uut.verify(PAY, REQ)
        assert.fail('expected throw')
      } catch (err) {
        assert.equal(err.message, 'down')
      }
    })

    it('applies a hard verify timeout and fails over', async () => {
      const uut = new RoundRobinFacilitatorClient([
        makeEntry('CDP', { verify: () => new Promise(() => {}) }),
        makeEntry('Dexter')
      ], { verifyTimeoutMs: 20 })

      const result = await uut.verify(PAY, REQ)
      assert.equal(result.isValid, true)
      assert.isFalse(uut.health.isHealthy('cdp'))
      assert.include(uut.health.getState('cdp').lastError, 'timed out')
    })

    it('applies a hard settle timeout and fails over', async () => {
      const uut = new RoundRobinFacilitatorClient([
        makeEntry('CDP', { settle: () => new Promise(() => {}) }),
        makeEntry('Dexter')
      ], { settleTimeoutMs: 20 })

      const result = await uut.settle(PAY, REQ)
      assert.equal(result.transaction, 'Dexter-tx')
      assert.isFalse(uut.health.isHealthy('cdp'))
    })

    it('prefers facilitators advertising the exact scheme/network', async () => {
      let cdpCalls = 0
      let dexterCalls = 0

      const uut = new RoundRobinFacilitatorClient([
        makeEntry('CDP', {
          getSupported: async () => ({
            kinds: [{ x402Version: 2, network: 'eip155:84532', scheme: 'exact' }],
            extensions: [],
            signers: {}
          }),
          verify: async () => {
            cdpCalls++
            return { isValid: true }
          }
        }),
        makeEntry('Dexter', {
          verify: async () => {
            dexterCalls++
            return { isValid: true, payer: '0xdexter' }
          }
        })
      ])

      const result = await uut.verify(PAY, REQ)
      assert.equal(cdpCalls, 0)
      assert.equal(dexterCalls, 1)
      assert.equal(result.payer, '0xdexter')
    })

    it('does not fail over on an explicit INVALID verdict result', async () => {
      let dexterCalls = 0
      const uut = new RoundRobinFacilitatorClient([
        makeEntry('CDP', {
          verify: async () => ({ isValid: false, invalidReason: 'invalid_signature' })
        }),
        makeEntry('Dexter', {
          verify: async () => {
            dexterCalls++
            return { isValid: true }
          }
        })
      ])

      const result = await uut.verify(PAY, REQ)
      assert.isFalse(result.isValid)
      assert.equal(result.invalidReason, 'invalid_signature')
      assert.equal(dexterCalls, 0)
      // The facilitator answered fine; it is not unhealthy.
      assert.isTrue(uut.health.isHealthy('cdp'))
    })

    it('does not fail over on a VerifyError invalid verdict (4xx)', async () => {
      let dexterCalls = 0
      const verifyError = Object.assign(new Error('invalid_signature: bad sig'), {
        name: 'VerifyError',
        statusCode: 400,
        invalidReason: 'invalid_signature'
      })

      const uut = new RoundRobinFacilitatorClient([
        makeEntry('CDP', { verify: async () => { throw verifyError } }),
        makeEntry('Dexter', {
          verify: async () => {
            dexterCalls++
            return { isValid: true }
          }
        })
      ])

      try {
        await uut.verify(PAY, REQ)
        assert.fail('expected throw')
      } catch (err) {
        assert.include(err.message, 'invalid_signature')
      }

      assert.equal(dexterCalls, 0)
      assert.isTrue(uut.health.isHealthy('cdp'))
    })

    it('fails over on a 5xx VerifyError', async () => {
      let dexterCalls = 0
      const verifyError = Object.assign(new Error('facilitator unavailable'), {
        name: 'VerifyError',
        statusCode: 503,
        invalidReason: 'server_error'
      })

      const uut = new RoundRobinFacilitatorClient([
        makeEntry('CDP', { verify: async () => { throw verifyError } }),
        makeEntry('Dexter', {
          verify: async () => {
            dexterCalls++
            return { isValid: true }
          }
        })
      ])

      const result = await uut.verify(PAY, REQ)
      assert.isTrue(result.isValid)
      assert.equal(dexterCalls, 1)
      assert.isFalse(uut.health.isHealthy('cdp'))
    })

    it('does not fail over on an explicit settle failure', async () => {
      let dexterCalls = 0
      const settleError = Object.assign(new Error('invalid_payment: nonce used'), {
        name: 'SettleError',
        statusCode: 400,
        errorReason: 'invalid_payment'
      })

      const uut = new RoundRobinFacilitatorClient([
        makeEntry('CDP', { settle: async () => { throw settleError } }),
        makeEntry('Dexter', {
          settle: async () => {
            dexterCalls++
            return { success: true, transaction: 'dexter-tx' }
          }
        })
      ])

      try {
        await uut.settle(PAY, REQ)
        assert.fail('expected throw')
      } catch (err) {
        assert.include(err.message, 'invalid_payment')
      }

      assert.equal(dexterCalls, 0)
    })

    it('returns an explicit success:false settle response without failover', async () => {
      let dexterCalls = 0
      const uut = new RoundRobinFacilitatorClient([
        makeEntry('CDP', {
          settle: async () => ({ success: false, errorReason: 'insufficient_funds' })
        }),
        makeEntry('Dexter', {
          settle: async () => {
            dexterCalls++
            return { success: true, transaction: 'dexter-tx' }
          }
        })
      ])

      const result = await uut.settle(PAY, REQ)
      assert.isFalse(result.success)
      assert.equal(result.errorReason, 'insufficient_funds')
      assert.equal(dexterCalls, 0)
    })

    it('keeps verify -> settle affinity for the same payment', async () => {
      const uut = new RoundRobinFacilitatorClient([
        makeEntry('CDP'),
        makeEntry('Dexter'),
        makeEntry('PayAI')
      ])

      const paymentA = { x402Version: 2, payload: { authorization: { nonce: 'nonce-A' } } }
      const paymentB = { x402Version: 2, payload: { authorization: { nonce: 'nonce-B' } } }

      // First settle advances the cursor to Dexter's position.
      const first = await uut.settle(paymentA, REQ)
      assert.equal(first.transaction, 'CDP-tx')

      // Verify paymentB with CDP, then settle must stick with CDP.
      const verified = await uut.verify(paymentB, REQ)
      assert.isTrue(verified.isValid)
      assert.equal(getPaymentFacilitator('nonce-B'), 'cdp')

      const second = await uut.settle(paymentB, REQ)
      assert.equal(second.transaction, 'CDP-tx')

      // The cursor is still advanced for the next distinct payment.
      const paymentC = { x402Version: 2, payload: { authorization: { nonce: 'nonce-C' } } }
      const third = await uut.settle(paymentC, REQ)
      assert.equal(third.transaction, 'Dexter-tx')
    })

    it('tolerates a partial getSupported failure', async () => {
      const uut = new RoundRobinFacilitatorClient([
        makeEntry('CDP', { getSupported: async () => { throw new Error('cdp supported down') } }),
        makeEntry('Dexter')
      ])

      const supported = await uut.getSupported()
      assert.lengthOf(supported.kinds, 1)
      assert.equal(supported.kinds[0].network, 'eip155:8453')
    })

    it('throws when every facilitator fails getSupported()', async () => {
      const uut = new RoundRobinFacilitatorClient([
        makeEntry('CDP', { getSupported: async () => { throw new Error('first failure') } }),
        makeEntry('Dexter', { getSupported: async () => { throw new Error('second failure') } })
      ])

      try {
        await uut.getSupported()
        assert.fail('expected throw')
      } catch (err) {
        assert.match(err.message, /failure/)
      }
    })

    it('caches supported capabilities and can invalidate the cache', async () => {
      let supportedCalls = 0
      let now = 1000
      const uut = new RoundRobinFacilitatorClient([
        makeEntry('CDP', {
          getSupported: async () => {
            supportedCalls++
            return {
              kinds: [{ x402Version: 2, network: 'eip155:8453', scheme: 'exact' }],
              extensions: [],
              signers: {}
            }
          }
        })
      ], { nowFn: () => now, supportedCacheTtlMs: 5000 })

      await uut.getSupported()
      now += 1000
      await uut.getSupported()
      assert.equal(supportedCalls, 1)

      now += 5001
      await uut.getSupported()
      assert.equal(supportedCalls, 2)

      uut.invalidateSupportedCache()
      await uut.getSupported()
      assert.equal(supportedCalls, 3)
    })

    it('negatively caches a failed getSupported for a short window', async () => {
      let now = 1000
      let cdpSupportedCalls = 0

      const uut = new RoundRobinFacilitatorClient([
        makeEntry('CDP', {
          getSupported: async () => {
            cdpSupportedCalls++
            throw new Error('supported down')
          }
        }),
        makeEntry('Dexter')
      ], { nowFn: () => now, supportedFailureCacheTtlMs: 3000 })

      const first = await uut.getSupported()
      assert.lengthOf(first.kinds, 1)
      assert.equal(cdpSupportedCalls, 1)

      // Within the negative-cache window CDP is not probed again.
      await uut.getSupported()
      assert.equal(cdpSupportedCalls, 1)

      now += 3001
      await uut.getSupported()
      assert.equal(cdpSupportedCalls, 2)
    })

    it('exposes a health snapshot for observability', async () => {
      const uut = new RoundRobinFacilitatorClient([makeEntry('CDP')])
      await uut.verify(PAY, REQ)
      const snapshot = uut.getHealthSnapshot()
      assert.equal(snapshot.cdp.totalSuccesses, 1)
      assert.equal(snapshot.cdp.consecutiveFailures, 0)
    })
  })
})
