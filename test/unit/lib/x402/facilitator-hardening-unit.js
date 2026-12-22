/* eslint-env mocha */
import { assert } from 'chai'

import {
  HARDENING_DEFAULTS,
  resolveHardeningConfig,
  withTimeout,
  timeoutError,
  FacilitatorHealthTracker,
  errorStatusCode,
  isTimeoutError,
  isAuthoritativeVerifyVerdict,
  isAuthoritativeSettleFailure
} from '../../../../src/lib/x402/facilitator-hardening.js'

describe('#facilitator-hardening', () => {
  const ENV_KEYS = [
    'X402_VERIFY_TIMEOUT_MS',
    'X402_SETTLE_TIMEOUT_MS',
    'X402_SUPPORTED_TIMEOUT_MS',
    'X402_FACILITATOR_COOLDOWN_BASE_MS',
    'X402_FACILITATOR_COOLDOWN_MAX_MS',
    'X402_SUPPORTED_CACHE_TTL_MS',
    'X402_SUPPORTED_FAILURE_CACHE_TTL_MS'
  ]
  let savedEnv

  beforeEach(() => {
    savedEnv = {}
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedEnv[key]
      }
    }
  })

  describe('#resolveHardeningConfig', () => {
    it('returns documented defaults when nothing is configured', () => {
      const cfg = resolveHardeningConfig()
      assert.equal(cfg.verifyTimeoutMs, HARDENING_DEFAULTS.verifyTimeoutMs)
      assert.equal(cfg.settleTimeoutMs, HARDENING_DEFAULTS.settleTimeoutMs)
      assert.equal(cfg.cooldownBaseMs, 30000)
      assert.equal(cfg.cooldownMaxMs, 600000)
    })

    it('honors environment overrides', () => {
      process.env.X402_VERIFY_TIMEOUT_MS = '1234'
      process.env.X402_SETTLE_TIMEOUT_MS = '5678'
      process.env.X402_SUPPORTED_TIMEOUT_MS = '4321'
      process.env.X402_FACILITATOR_COOLDOWN_BASE_MS = '1000'
      process.env.X402_FACILITATOR_COOLDOWN_MAX_MS = '8000'
      process.env.X402_SUPPORTED_CACHE_TTL_MS = '2500'
      process.env.X402_SUPPORTED_FAILURE_CACHE_TTL_MS = '1500'

      const cfg = resolveHardeningConfig()
      assert.equal(cfg.verifyTimeoutMs, 1234)
      assert.equal(cfg.settleTimeoutMs, 5678)
      assert.equal(cfg.supportedTimeoutMs, 4321)
      assert.equal(cfg.cooldownBaseMs, 1000)
      assert.equal(cfg.cooldownMaxMs, 8000)
      assert.equal(cfg.supportedCacheTtlMs, 2500)
      assert.equal(cfg.supportedFailureCacheTtlMs, 1500)
    })

    it('explicit opts beat environment variables', () => {
      process.env.X402_VERIFY_TIMEOUT_MS = '1234'
      const cfg = resolveHardeningConfig({ verifyTimeoutMs: 999 })
      assert.equal(cfg.verifyTimeoutMs, 999)
    })

    it('ignores invalid env values and clamps max cooldown above base', () => {
      process.env.X402_VERIFY_TIMEOUT_MS = 'not-a-number'
      process.env.X402_FACILITATOR_COOLDOWN_BASE_MS = '5000'
      process.env.X402_FACILITATOR_COOLDOWN_MAX_MS = '100'

      const cfg = resolveHardeningConfig()
      assert.equal(cfg.verifyTimeoutMs, HARDENING_DEFAULTS.verifyTimeoutMs)
      assert.equal(cfg.cooldownBaseMs, 5000)
      assert.equal(cfg.cooldownMaxMs, 5000)
    })
  })

  describe('#withTimeout', () => {
    it('resolves when the call completes in time', async () => {
      const value = await withTimeout(async () => 'ok', 100, 'test')
      assert.equal(value, 'ok')
    })

    it('passes through when no timeout is configured', async () => {
      const value = await withTimeout(async () => 'ok', 0, 'test')
      assert.equal(value, 'ok')
    })

    it('rejects with a tagged timeout error', async () => {
      try {
        await withTimeout(() => new Promise(() => {}), 10, 'verify via test')
        assert.fail('expected timeout')
      } catch (err) {
        assert.equal(err.code, 'X402_TIMEOUT')
        assert.isTrue(err.isTimeout)
        assert.include(err.message, 'verify via test timed out after 10ms')
      }
    })

    it('builds timeout errors with the helper', () => {
      const err = timeoutError('settle', 20)
      assert.include(err.message, 'settle timed out after 20ms')
    })
  })

  describe('#FacilitatorHealthTracker', () => {
    it('applies exponential cooldown capped at max and resets on success', () => {
      let now = 1000
      const tracker = new FacilitatorHealthTracker({
        cooldownBaseMs: 30000,
        cooldownMaxMs: 100000,
        nowFn: () => now
      })

      assert.isTrue(tracker.isHealthy('a'))

      const first = tracker.recordFailure('a', new Error('e1'))
      assert.equal(first.cooldownMs, 30000)
      assert.isFalse(tracker.isHealthy('a'))
      assert.equal(tracker.cooldownRemainingMs('a'), 30000)

      now += 30001
      assert.isTrue(tracker.isHealthy('a'))

      const second = tracker.recordFailure('a', new Error('e2'))
      assert.equal(second.cooldownMs, 60000)

      now += 60001
      const third = tracker.recordFailure('a', new Error('e3'))
      assert.equal(third.cooldownMs, 100000)

      now += 100001
      const fourth = tracker.recordFailure('a', new Error('e4'))
      assert.equal(fourth.cooldownMs, 100000)
      assert.equal(tracker.getState('a').totalFailures, 4)
      assert.equal(tracker.getState('a').consecutiveFailures, 4)

      tracker.recordSuccess('a')
      assert.equal(tracker.getState('a').consecutiveFailures, 0)
      assert.equal(tracker.getState('a').totalSuccesses, 1)
      assert.isTrue(tracker.isHealthy('a'))

      const snapshot = tracker.snapshot()
      assert.equal(snapshot.a.totalFailures, 4)
    })
  })

  describe('error classification', () => {
    it('extracts status codes', () => {
      assert.equal(errorStatusCode({ statusCode: 500 }), 500)
      assert.equal(errorStatusCode({ status: 404 }), 404)
      assert.isNull(errorStatusCode(new Error('no status')))
    })

    it('recognizes timeout errors', () => {
      assert.isTrue(isTimeoutError(timeoutError('x', 1)))
      assert.isTrue(isTimeoutError(Object.assign(new Error('t'), { name: 'AbortError' })))
      assert.isFalse(isTimeoutError(new Error('other')))
      assert.isFalse(isTimeoutError(null))
    })

    it('classifies authoritative verify verdicts vs failover-able errors', () => {
      assert.isFalse(isAuthoritativeVerifyVerdict(new Error('network down')))
      assert.isFalse(isAuthoritativeVerifyVerdict(Object.assign(new Error('server'), { statusCode: 500, invalidReason: 'x' })))
      assert.isFalse(isAuthoritativeVerifyVerdict(Object.assign(new Error('server'), { name: 'VerifyError', statusCode: 503 })))

      assert.isTrue(isAuthoritativeVerifyVerdict(Object.assign(new Error('bad'), { name: 'VerifyError', statusCode: 400 })))
      assert.isTrue(isAuthoritativeVerifyVerdict({ invalidReason: 'invalid_signature' }))
      assert.isTrue(isAuthoritativeVerifyVerdict({ invalidMessage: 'bad sig' }))
      assert.isTrue(isAuthoritativeVerifyVerdict({ isValid: false }))
    })

    it('classifies authoritative settle failures vs failover-able errors', () => {
      assert.isFalse(isAuthoritativeSettleFailure(new Error('network down')))
      assert.isFalse(isAuthoritativeSettleFailure(Object.assign(new Error('server'), { statusCode: 500, errorReason: 'x' })))
      assert.isFalse(isAuthoritativeSettleFailure(Object.assign(new Error('server'), { name: 'SettleError', statusCode: 502 })))

      assert.isTrue(isAuthoritativeSettleFailure(Object.assign(new Error('bad'), { name: 'SettleError', statusCode: 400 })))
      assert.isTrue(isAuthoritativeSettleFailure({ errorReason: 'invalid_payment' }))
      assert.isTrue(isAuthoritativeSettleFailure({ success: false }))
    })
  })
})
