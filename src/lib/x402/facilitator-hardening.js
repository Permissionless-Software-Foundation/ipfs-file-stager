/*
  Hardening helpers for the x402 facilitator clients.

  - Hard per-call timeouts (verify / settle / supported), env-configurable.
  - Per-facilitator health state: consecutive failure count + exponential
    cooldown (30s * 2^n, capped at 10 minutes by default).
  - Error classification: explicit INVALID-payment verdicts from a facilitator
    are authoritative and must NOT trigger failover to another facilitator;
    only transport/timeout/5xx errors fail over.

  All settings are env-driven with safe defaults and no secrets.
*/

import config from '../../../config/index.js'

export const HARDENING_DEFAULTS = {
  verifyTimeoutMs: 10000,
  settleTimeoutMs: 20000,
  supportedTimeoutMs: 10000,
  cooldownBaseMs: 30000,
  cooldownMaxMs: 600000,
  supportedCacheTtlMs: 300000,
  supportedFailureCacheTtlMs: 30000
}

function parsePositiveNumber (value) {
  if (value === undefined || value === null || value === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function envNumber (name) {
  return parsePositiveNumber(process.env[name])
}

function firstDefined (...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value
  }
  return undefined
}

// Resolve the hardening configuration. Precedence:
// explicit opts > environment variables > config.x402 > defaults.
export function resolveHardeningConfig (opts = {}) {
  const x = config.x402 || {}

  const cooldownBaseMs = firstDefined(
    parsePositiveNumber(opts.cooldownBaseMs),
    envNumber('X402_FACILITATOR_COOLDOWN_BASE_MS'),
    parsePositiveNumber(x.facilitatorCooldownBaseMs),
    HARDENING_DEFAULTS.cooldownBaseMs
  )

  const cooldownMaxMs = Math.max(
    cooldownBaseMs,
    firstDefined(
      parsePositiveNumber(opts.cooldownMaxMs),
      envNumber('X402_FACILITATOR_COOLDOWN_MAX_MS'),
      parsePositiveNumber(x.facilitatorCooldownMaxMs),
      HARDENING_DEFAULTS.cooldownMaxMs
    )
  )

  return {
    verifyTimeoutMs: firstDefined(
      parsePositiveNumber(opts.verifyTimeoutMs),
      envNumber('X402_VERIFY_TIMEOUT_MS'),
      parsePositiveNumber(x.verifyTimeoutMs),
      HARDENING_DEFAULTS.verifyTimeoutMs
    ),
    settleTimeoutMs: firstDefined(
      parsePositiveNumber(opts.settleTimeoutMs),
      envNumber('X402_SETTLE_TIMEOUT_MS'),
      parsePositiveNumber(x.settleTimeoutMs),
      HARDENING_DEFAULTS.settleTimeoutMs
    ),
    supportedTimeoutMs: firstDefined(
      parsePositiveNumber(opts.supportedTimeoutMs),
      envNumber('X402_SUPPORTED_TIMEOUT_MS'),
      parsePositiveNumber(x.supportedTimeoutMs),
      HARDENING_DEFAULTS.supportedTimeoutMs
    ),
    cooldownBaseMs,
    cooldownMaxMs,
    supportedCacheTtlMs: firstDefined(
      parsePositiveNumber(opts.supportedCacheTtlMs),
      envNumber('X402_SUPPORTED_CACHE_TTL_MS'),
      parsePositiveNumber(x.supportedCacheTtlMs),
      HARDENING_DEFAULTS.supportedCacheTtlMs
    ),
    supportedFailureCacheTtlMs: firstDefined(
      parsePositiveNumber(opts.supportedFailureCacheTtlMs),
      envNumber('X402_SUPPORTED_FAILURE_CACHE_TTL_MS'),
      parsePositiveNumber(x.supportedFailureCacheTtlMs),
      HARDENING_DEFAULTS.supportedFailureCacheTtlMs
    )
  }
}

export function timeoutError (label, timeoutMs) {
  const err = new Error(`${label} timed out after ${timeoutMs}ms`)
  err.code = 'X402_TIMEOUT'
  err.isTimeout = true
  return err
}

// Run fn() with a hard timeout. The timer is always cleared and unref'd so it
// never keeps the process alive.
export async function withTimeout (fn, timeoutMs, label = 'x402 facilitator call') {
  if (!timeoutMs || timeoutMs <= 0) return fn()

  let timer
  const timeoutPromise = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(timeoutError(label, timeoutMs)), timeoutMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
  })

  try {
    return await Promise.race([Promise.resolve().then(fn), timeoutPromise])
  } finally {
    clearTimeout(timer)
  }
}

// Per-facilitator health state with exponential cooldown.
export class FacilitatorHealthTracker {
  constructor (opts = {}) {
    this.cooldownBaseMs = parsePositiveNumber(opts.cooldownBaseMs) || HARDENING_DEFAULTS.cooldownBaseMs
    this.cooldownMaxMs = parsePositiveNumber(opts.cooldownMaxMs) || HARDENING_DEFAULTS.cooldownMaxMs
    this.nowFn = opts.nowFn || (() => Date.now())
    this.state = new Map()
  }

  getState (id) {
    if (!this.state.has(id)) {
      this.state.set(id, {
        consecutiveFailures: 0,
        cooldownUntil: 0,
        totalFailures: 0,
        totalSuccesses: 0,
        lastError: null,
        lastFailureAt: null,
        lastSuccessAt: null
      })
    }
    return this.state.get(id)
  }

  isHealthy (id) {
    const state = this.getState(id)
    return !(state.cooldownUntil > this.nowFn())
  }

  cooldownRemainingMs (id) {
    const state = this.getState(id)
    return Math.max(0, state.cooldownUntil - this.nowFn())
  }

  recordSuccess (id) {
    const state = this.getState(id)
    state.consecutiveFailures = 0
    state.cooldownUntil = 0
    state.totalSuccesses++
    state.lastSuccessAt = this.nowFn()
    state.lastError = null
    return state
  }

  recordFailure (id, err) {
    const state = this.getState(id)
    state.consecutiveFailures++
    state.totalFailures++
    state.lastFailureAt = this.nowFn()
    state.lastError = err?.message || String(err)

    // 30s * 2^n, capped. First failure => base cooldown.
    const exponent = state.consecutiveFailures - 1
    const cooldownMs = Math.min(
      this.cooldownBaseMs * Math.pow(2, exponent),
      this.cooldownMaxMs
    )
    state.cooldownUntil = this.nowFn() + cooldownMs
    state.lastCooldownMs = cooldownMs

    return { state, cooldownMs }
  }

  snapshot () {
    const out = {}
    for (const [id, state] of this.state.entries()) {
      out[id] = { ...state }
    }
    return out
  }
}

export function errorStatusCode (err) {
  const status = err?.statusCode ?? err?.status
  const parsed = Number(status)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

export function isTimeoutError (err) {
  if (!err) return false
  return Boolean(err.isTimeout) ||
    err.code === 'X402_TIMEOUT' ||
    err.name === 'AbortError' ||
    err.name === 'TimeoutError'
}

// An explicit INVALID-payment verdict from a facilitator is authoritative for
// that payment. Only transport/timeout/5xx errors should fail over.
export function isAuthoritativeVerifyVerdict (err) {
  if (!err) return false

  const status = errorStatusCode(err)
  if (status && status >= 500) return false

  // x402 HTTPFacilitatorClient throws VerifyError when a facilitator returns a
  // verify response that carries isValid:false (with an invalidReason).
  if (err.name === 'VerifyError') return status === null || status < 500
  if (typeof err.invalidReason === 'string' && err.invalidReason.trim()) {
    return status === null || status < 500
  }
  if (typeof err.invalidMessage === 'string' && err.invalidMessage.trim()) {
    return status === null || status < 500
  }
  if (err.isValid === false) return true

  return false
}

// A non-5xx settle failure returned by the facilitator (SettleError with an
// errorReason, or a success:false response) is an explicit verdict for that
// payment and must not be retried on another facilitator.
export function isAuthoritativeSettleFailure (err) {
  if (!err) return false

  const status = errorStatusCode(err)
  if (status && status >= 500) return false

  if (err.name === 'SettleError') return status === null || status < 500
  if (typeof err.errorReason === 'string' && err.errorReason.trim()) {
    return status === null || status < 500
  }
  if (err.success === false) return true

  return false
}
