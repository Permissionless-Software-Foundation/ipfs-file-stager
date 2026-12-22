/*
  Multi-facilitator client for x402 (Base USDC) payments.

  Keeps the phase-1 public API (entries, getSupported, verify, settle,
  getRoundRobinKey, cursorByKey) and adds the production hardening requested by
  devops:

  - Per-facilitator health state: consecutive failure count + exponential
    cooldown (X402_FACILITATOR_COOLDOWN_BASE_MS, default 30s x 2^n, capped at
    X402_FACILITATOR_COOLDOWN_MAX_MS, default 10 min). Unhealthy facilitators
    are skipped until their cooldown expires.
  - Hard per-call timeouts: verify (X402_VERIFY_TIMEOUT_MS, default 10s),
    settle (X402_SETTLE_TIMEOUT_MS, default 20s), supported
    (X402_SUPPORTED_TIMEOUT_MS, default 10s).
  - Capability-aware selection: each facilitator's /supported list is cached
    (X402_SUPPORTED_CACHE_TTL_MS, default 5 min) and facilitators advertising
    the exact scheme/network needed are preferred; round-robin runs over that
    capable subset.
  - Failover semantics: an explicit INVALID-payment verdict (isValid:false with
    a payment invalidReason, or the x402 VerifyError equivalent) is
    authoritative for that payment and never triggers failover. Only
    transport/timeout/5xx errors fail over.
  - Payment affinity: verify records the facilitator that accepted the payment,
    and settle for the same payment starts with that facilitator so the payment
    is not mixed across facilitators mid-verification.
*/

import {
  resolveHardeningConfig,
  withTimeout,
  FacilitatorHealthTracker,
  isAuthoritativeVerifyVerdict,
  isAuthoritativeSettleFailure
} from './facilitator-hardening.js'
import { getPaymentReference } from './payment-reference.js'
import { recordPaymentFacilitator } from './facilitator-attribution.js'

const DEFAULT_MAX_AFFINITY_ENTRIES = 1000

export class RoundRobinFacilitatorClient {
  constructor (facilitatorEntries = [], opts = {}) {
    if (!Array.isArray(facilitatorEntries) || facilitatorEntries.length === 0) {
      throw new Error('RoundRobinFacilitatorClient requires at least one facilitator entry.')
    }

    this.entries = facilitatorEntries
    this.cursorByKey = new Map()
    this.opts = opts
    this.hardening = resolveHardeningConfig(opts)
    this.nowFn = opts.nowFn || (() => Date.now())

    this.health = opts.healthTracker || new FacilitatorHealthTracker({
      cooldownBaseMs: this.hardening.cooldownBaseMs,
      cooldownMaxMs: this.hardening.cooldownMaxMs,
      nowFn: this.nowFn
    })

    // entryId -> { supported, error, fetchedAt, expiresAt }
    this.supportedCache = new Map()

    // paymentReference -> entryId (verify -> settle affinity)
    this.paymentAffinity = new Map()
    this.maxAffinityEntries = opts.maxAffinityEntries || DEFAULT_MAX_AFFINITY_ENTRIES
  }

  _entryId (entry, idx) {
    return entry?.key || entry?.name || entry?.url || `facilitator-${idx}`
  }

  _entryLabel (entry, idx) {
    return entry?.name || entry?.key || `facilitator-${idx}`
  }

  _entryAttributionName (entry, idx) {
    return entry?.key || entry?.name || `facilitator-${idx}`
  }

  async _getSupportedForEntry (entry, idx, opts = {}) {
    const id = this._entryId(entry, idx)
    const now = this.nowFn()
    const cached = this.supportedCache.get(id)

    if (!opts.forceRefresh && cached && cached.expiresAt > now) {
      if (cached.error) {
        // Short-lived negative cache: avoids paying the /supported timeout on
        // every request while a facilitator is down.
        throw new Error(cached.error)
      }
      return cached.supported
    }

    try {
      const supported = await withTimeout(
        () => entry.client.getSupported(),
        this.hardening.supportedTimeoutMs,
        `getSupported via ${this._entryLabel(entry, idx)}`
      )

      this.supportedCache.set(id, {
        supported,
        error: null,
        fetchedAt: this.nowFn(),
        expiresAt: this.nowFn() + this.hardening.supportedCacheTtlMs
      })

      return supported
    } catch (err) {
      // Prefer stale capability data over losing discovery entirely.
      if (cached && cached.supported) return cached.supported

      this.supportedCache.set(id, {
        supported: null,
        error: err?.message || String(err),
        fetchedAt: this.nowFn(),
        expiresAt: this.nowFn() + this.hardening.supportedFailureCacheTtlMs
      })

      throw err
    }
  }

  async getSupported () {
    const settled = await Promise.allSettled(
      this.entries.map(async (entry, idx) => {
        const supported = await this._getSupportedForEntry(entry, idx)
        return { supported, entry }
      })
    )

    const supportedList = settled
      .filter(result => result.status === 'fulfilled')
      .map(result => result.value)

    if (supportedList.length === 0 && settled.length > 0) {
      const firstFailure = settled.find(result => result.status === 'rejected')
      throw firstFailure?.reason || new Error('All facilitators failed getSupported().')
    }

    const kindsByKey = new Map()
    const extensionsByKey = new Map()
    const signers = {}

    for (const { supported } of supportedList) {
      for (const kind of (supported?.kinds || [])) {
        const key = `${kind.x402Version}|${kind.network}|${kind.scheme}`
        if (!kindsByKey.has(key)) {
          kindsByKey.set(key, kind)
        }
      }

      for (const ext of (supported?.extensions || [])) {
        const key = JSON.stringify(ext)
        if (!extensionsByKey.has(key)) {
          extensionsByKey.set(key, ext)
        }
      }

      const signerMap = supported?.signers || {}
      for (const [networkKey, addresses] of Object.entries(signerMap)) {
        if (!Array.isArray(addresses)) continue
        if (!Array.isArray(signers[networkKey])) {
          signers[networkKey] = []
        }
        for (const addr of addresses) {
          if (!signers[networkKey].includes(addr)) {
            signers[networkKey].push(addr)
          }
        }
      }
    }

    return {
      kinds: Array.from(kindsByKey.values()),
      extensions: Array.from(extensionsByKey.values()),
      signers
    }
  }

  // true/false when the facilitator advertises kinds; null when capability is
  // unknown (no kinds advertised or /supported could not be read).
  _entrySupportsRequirements (supported, paymentPayload, paymentRequirements) {
    const kinds = supported?.kinds
    if (!Array.isArray(kinds) || kinds.length === 0) return null

    const network = paymentRequirements?.network
    const scheme = paymentRequirements?.scheme
    if (!network || !scheme) return null

    const version = paymentPayload?.x402Version ?? paymentRequirements?.x402Version

    return kinds.some(kind => {
      if (!kind || kind.network !== network || kind.scheme !== scheme) return false
      if (version === undefined || version === null) return true
      if (kind.x402Version === undefined || kind.x402Version === null) return true
      return Number(kind.x402Version) === Number(version)
    })
  }

  async _capabilityForEntry (entry, idx, paymentPayload, paymentRequirements) {
    try {
      const supported = await this._getSupportedForEntry(entry, idx)
      return this._entrySupportsRequirements(supported, paymentPayload, paymentRequirements)
    } catch (err) {
      // Capability discovery failing does not take a facilitator out of
      // rotation; it only means we can not prefer it by capability.
      return null
    }
  }

  // Resolve the pool of facilitators eligible for this payment: healthy ones,
  // narrowed to those advertising the exact scheme/network when any do.
  async _selectEligibleEntries (paymentPayload, paymentRequirements) {
    const capabilities = await Promise.all(
      this.entries.map((entry, idx) =>
        this._capabilityForEntry(entry, idx, paymentPayload, paymentRequirements)
      )
    )

    const healthy = []
    const capable = []
    const cooling = []

    this.entries.forEach((entry, idx) => {
      const id = this._entryId(entry, idx)
      if (!this.health.isHealthy(id)) {
        cooling.push({
          label: this._entryLabel(entry, idx),
          remainingMs: this.health.cooldownRemainingMs(id)
        })
        return
      }

      healthy.push(entry)
      if (capabilities[idx] === true) capable.push(entry)
    })

    if (healthy.length === 0) {
      const detail = cooling
        .map(c => `${c.label} (cooldown ${c.remainingMs}ms remaining)`)
        .join(', ')
      const err = new Error(`All x402 facilitators are unhealthy/cooling down: ${detail}`)
      err.code = 'X402_ALL_FACILITATORS_UNHEALTHY'
      err.isFacilitatorUnavailable = true
      throw err
    }

    // Prefer facilitators that explicitly advertise the exact scheme/network.
    // If none advertise a match (or capability is unknown), fall back to the
    // full healthy pool.
    if (capable.length > 0) return capable
    return healthy
  }

  _recordAffinity (reference, entryId) {
    if (!reference || !entryId) return
    if (this.paymentAffinity.has(reference)) {
      this.paymentAffinity.delete(reference)
    }
    this.paymentAffinity.set(reference, entryId)

    while (this.paymentAffinity.size > this.maxAffinityEntries) {
      const oldest = this.paymentAffinity.keys().next().value
      this.paymentAffinity.delete(oldest)
    }
  }

  _clearAffinity (reference) {
    if (!reference) return
    this.paymentAffinity.delete(reference)
  }

  _affinityEntry (reference, eligible) {
    if (!reference) return null
    const affinityId = this.paymentAffinity.get(reference)
    if (!affinityId) return null

    const entry = this.entries.find((e, idx) => this._entryId(e, idx) === affinityId)
    if (!entry) return null
    if (!eligible.includes(entry)) return null
    return entry
  }

  _orderFromCursor (eligible, start) {
    const total = this.entries.length
    return [...eligible].sort((a, b) => {
      const ai = this.entries.indexOf(a)
      const bi = this.entries.indexOf(b)
      return ((ai - start + total) % total) - ((bi - start + total) % total)
    })
  }

  async verify (paymentPayload, paymentRequirements) {
    const reference = getPaymentReference(paymentPayload)
    const eligible = await this._selectEligibleEntries(paymentPayload, paymentRequirements)

    // Verify prefers the registry order (CDP primary, then fallbacks), with
    // affinity first when retrying the same payment.
    let ordered = [...eligible]
    const affinityEntry = this._affinityEntry(reference, eligible)
    if (affinityEntry) {
      ordered = [affinityEntry, ...ordered.filter(e => e !== affinityEntry)]
    }

    const attempts = []
    let lastError

    for (const entry of ordered) {
      const idx = this.entries.indexOf(entry)
      const id = this._entryId(entry, idx)
      const label = this._entryLabel(entry, idx)

      try {
        const result = await withTimeout(
          () => entry.client.verify(paymentPayload, paymentRequirements),
          this.hardening.verifyTimeoutMs,
          `verify via ${label}`
        )

        this.health.recordSuccess(id)

        // Explicit INVALID verdict: authoritative for this payment, no failover.
        if (result && result.isValid === false) {
          console.log(`[x402] verify rejected by ${label}${result.invalidReason ? `: ${result.invalidReason}` : ''}`)
          return result
        }

        this._recordAffinity(reference, id)
        recordPaymentFacilitator(reference, this._entryAttributionName(entry, idx))
        return result
      } catch (err) {
        if (isAuthoritativeVerifyVerdict(err)) {
          // The facilitator answered with an explicit invalid-payment verdict.
          this.health.recordSuccess(id)
          console.log(`[x402] verify invalid verdict from ${label}: ${err.message}`)
          throw err
        }

        this.health.recordFailure(id, err)
        attempts.push({
          name: label,
          url: entry.url || '',
          error: err?.message || String(err)
        })
        lastError = err
      }
    }

    if (lastError && attempts.length > 1) {
      try {
        lastError.attempts = attempts
      } catch (err) {
        // Ignore non-extensible error objects.
      }
    }

    throw lastError || new Error('All facilitators failed verify().')
  }

  async settle (paymentPayload, paymentRequirements) {
    const key = this.getRoundRobinKey(paymentPayload, paymentRequirements)
    const reference = getPaymentReference(paymentPayload)
    const eligible = await this._selectEligibleEntries(paymentPayload, paymentRequirements)

    const start = this.cursorByKey.get(key) || 0
    let ordered = this._orderFromCursor(eligible, start)

    // Stick with the facilitator that verified this payment, when possible.
    const affinityEntry = this._affinityEntry(reference, eligible)
    if (affinityEntry) {
      ordered = [affinityEntry, ...ordered.filter(e => e !== affinityEntry)]
    }

    const attempts = []

    for (const entry of ordered) {
      const idx = this.entries.indexOf(entry)
      const id = this._entryId(entry, idx)
      const label = this._entryLabel(entry, idx)

      try {
        const result = await withTimeout(
          () => entry.client.settle(paymentPayload, paymentRequirements),
          this.hardening.settleTimeoutMs,
          `settle via ${label}`
        )

        // An explicit success:false response is an authoritative settlement
        // failure for this payment; do not fail over to another facilitator.
        if (result && result.success === false) {
          this.health.recordSuccess(id)
          this._clearAffinity(reference)
          console.log(`[x402] settle rejected by ${label}: ${result.errorReason || 'unknown reason'}`)
          return result
        }

        this.health.recordSuccess(id)
        this.cursorByKey.set(key, (idx + 1) % this.entries.length)
        this._clearAffinity(reference)
        recordPaymentFacilitator(reference, this._entryAttributionName(entry, idx))

        const tx = result?.transaction || 'n/a'
        console.log(`[x402] payment settled via ${label} (${entry.url || 'no-url'}) tx=${tx}`)
        return result
      } catch (err) {
        if (isAuthoritativeSettleFailure(err)) {
          this.health.recordSuccess(id)
          this._clearAffinity(reference)
          console.log(`[x402] settle authoritative failure from ${label}: ${err.message}`)
          throw err
        }

        this.health.recordFailure(id, err)
        attempts.push({
          name: label,
          url: entry.url || '',
          error: err?.message || String(err)
        })
      }
    }

    const message = attempts
      .map(a => `${a.name}${a.url ? ` (${a.url})` : ''}: ${a.error}`)
      .join(' | ')
    throw new Error(`All facilitators failed settle() for ${key}. Attempts: ${message}`)
  }

  getRoundRobinKey (paymentPayload, paymentRequirements) {
    const version = paymentPayload?.x402Version || 'unknown'
    const network = paymentRequirements?.network || 'unknown'
    const scheme = paymentRequirements?.scheme || 'unknown'
    return `${version}|${network}|${scheme}`
  }

  // Operational visibility helpers.
  getHealthSnapshot () {
    return this.health.snapshot()
  }

  invalidateSupportedCache () {
    this.supportedCache.clear()
  }
}
