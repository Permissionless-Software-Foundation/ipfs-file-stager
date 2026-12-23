/*
  Persisted x402 settlement ledger use-case.

  Replaces in-memory usage counting for x402 payments with a durable record per
  payment reference (EIP-3009 nonce, or a deterministic fallback hash) stored in
  the same MongoDB/Mongoose stack master already uses for users and usage.

  Replay protection:
    `reference` has a unique index. `reservePayment()` records a payment as
    `verify` before any BCH is spent; a second request carrying the same
    payment payload is rejected (not double-counted). After a successful pin
    claim, `markSettled()` marks the record consumed and attaches the BCH
    funding txid + claim txid (audit trail: USDC-in -> BCH-out, W1 §4).
    A failed attempt is recorded as `failed` and left unconsumed, so the same
    payment reference can be retried after operator intervention.

  Retention:
    Records older than X402_LEDGER_RETENTION_DAYS (default 90) are pruned with a
    lazy, throttled prune run at startup / on demand.
*/

import config from '../../config/index.js'
import { getPaymentReference } from '../lib/x402/payment-reference.js'

const DEFAULT_RETENTION_DAYS = 90
const DEFAULT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000
const MS_PER_DAY = 24 * 60 * 60 * 1000

function parsePositiveNumber (value) {
  if (value === undefined || value === null || value === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function nullable (value) {
  if (value === undefined || value === null || value === '') return null
  return value
}

function stringOrNull (value) {
  if (value === undefined || value === null || value === '') return null
  return String(value)
}

function errorMessage (err) {
  if (!err) return null
  return err.message || String(err)
}

function eventEntry (inObj = {}) {
  const event = {
    status: inObj.status,
    timestamp: inObj.timestamp || new Date()
  }
  if (inObj.facilitator) event.facilitator = String(inObj.facilitator)
  if (inObj.error) event.error = String(inObj.error)
  if (inObj.paymentTxid) event.paymentTxid = String(inObj.paymentTxid)
  if (inObj.claimTxid) event.claimTxid = String(inObj.claimTxid)
  if (inObj.retry) event.retry = true
  return event
}

export class SettlementLedger {
  constructor (localConfig = {}) {
    this.adapters = localConfig.adapters
    this.config = localConfig.config || config
    this.model = localConfig.model || this.adapters?.localdb?.X402Settlement || null
    this.nowFn = localConfig.nowFn || (() => Date.now())
    this.lastPruneAt = 0

    this.reservePayment = this.reservePayment.bind(this)
    this.checkPayment = this.checkPayment.bind(this)
    this.getRecord = this.getRecord.bind(this)
    this.findByCid = this.findByCid.bind(this)
    this.markSettled = this.markSettled.bind(this)
    this.markFailed = this.markFailed.bind(this)
    this.listRecords = this.listRecords.bind(this)
    this.prune = this.prune.bind(this)
    this.pruneIfDue = this.pruneIfDue.bind(this)
  }

  _requireModel () {
    if (!this.model) {
      const err = new Error(
        'Settlement ledger model is not available (adapters.localdb.X402Settlement missing).'
      )
      err.code = 'X402_LEDGER_UNAVAILABLE'
      throw err
    }
    return this.model
  }

  getRetentionDays () {
    const fromEnv = parsePositiveNumber(process.env.X402_LEDGER_RETENTION_DAYS)
    if (fromEnv) return fromEnv

    const fromConfig = parsePositiveNumber(this.config?.x402?.ledgerRetentionDays)
    if (fromConfig) return fromConfig

    return DEFAULT_RETENTION_DAYS
  }

  getPruneIntervalMs () {
    const fromEnv = parsePositiveNumber(process.env.X402_LEDGER_PRUNE_INTERVAL_MS)
    if (fromEnv) return fromEnv

    return DEFAULT_PRUNE_INTERVAL_MS
  }

  _resolveReference (inObj = {}) {
    const explicit = nullable(inObj.reference)
    if (explicit) return String(explicit).trim()

    const fromPayment = getPaymentReference(inObj.payment)
    if (fromPayment) return fromPayment

    return null
  }

  _buildRecordData (inObj = {}) {
    const payment = inObj.payment || {}
    const now = new Date(inObj.now || this.nowFn())

    return {
      reference: inObj.reference,
      nonce: stringOrNull(inObj.nonce ?? payment.nonce),
      status: inObj.status || 'verify',
      consumed: Boolean(inObj.consumed),
      amountAtomic: stringOrNull(inObj.amountAtomic ?? payment.amountAtomic),
      amountUsdc: parsePositiveNumber(inObj.amountUsdc ?? payment.amountUsdc) ?? null,
      payTo: stringOrNull(inObj.payTo ?? payment.to),
      payer: stringOrNull(inObj.payer ?? payment.from),
      network: stringOrNull(inObj.network ?? payment.network),
      scheme: stringOrNull(inObj.scheme ?? payment.scheme),
      facilitator: stringOrNull(inObj.facilitator),
      cid: stringOrNull(inObj.cid),
      filename: stringOrNull(inObj.filename),
      paymentTxid: stringOrNull(inObj.paymentTxid),
      claimTxid: stringOrNull(inObj.claimTxid),
      attempts: inObj.attempts || 1,
      lastError: stringOrNull(inObj.lastError),
      events: inObj.events || [],
      verifiedAt: inObj.verifiedAt || (inObj.status === 'verify' || !inObj.status ? now : null),
      settledAt: inObj.settledAt || (inObj.status === 'settled' ? now : null),
      failedAt: inObj.failedAt || (inObj.status === 'failed' ? now : null),
      consumedAt: inObj.consumedAt || (inObj.consumed ? now : null)
    }
  }

  async getRecord (reference) {
    const model = this._requireModel()
    const ref = this._resolveReference({ reference })
    if (!ref) return null

    return model.findOne({ reference: ref })
  }

  // All ledger records for a CID, optionally narrowed by additional query
  // fields (e.g. { status: 'settled' }). Used by the pending-claim dedupe
  // pre-check: a settled record carrying a claimTxid means this stager already
  // broadcast a pin claim for the CID, even if the pin-service has not yet
  // confirmed it (broadcast-but-not-yet-confirmed window).
  async findByCid (cid, filter = {}) {
    const model = this._requireModel()
    if (!cid || typeof cid !== 'string') return []

    const query = { ...(filter || {}), cid }
    return model.find(query)
  }

  // Pure check (no write): is this payment reference reusable?
  async checkPayment (inObj = {}) {
    const ref = this._resolveReference(inObj)
    if (!ref) {
      return {
        allowed: false,
        replay: false,
        reference: null,
        record: null,
        reason: 'could not determine the x402 payment reference'
      }
    }

    const record = await this.getRecord(ref)
    if (!record) {
      return { allowed: true, replay: false, reference: ref, record: null, reason: null }
    }

    const reusable = record.status === 'failed'
    return {
      allowed: reusable,
      replay: !reusable,
      reference: ref,
      record,
      status: record.status,
      reason: reusable
        ? null
        : `x402 payment reference ${ref} has already been used (status=${record.status})`
    }
  }

  // Record a validated payment before any BCH is spent. Returns
  // { ok, replay, record, reason }. A previously failed record may be retried.
  async reservePayment (inObj = {}) {
    const model = this._requireModel()
    const ref = this._resolveReference(inObj)
    if (!ref) {
      throw new Error('Cannot record x402 payment: no payment reference/nonce.')
    }

    const now = new Date(this.nowFn())
    const existing = await model.findOne({ reference: ref })

    if (existing) {
      if (existing.status === 'failed') {
        const attempts = Number(existing.attempts || 1) + 1
        const facilitator = stringOrNull(inObj.facilitator) || stringOrNull(existing.facilitator)
        const update = {
          $set: {
            status: 'verify',
            consumed: false,
            facilitator,
            cid: stringOrNull(inObj.cid) || existing.cid || null,
            filename: stringOrNull(inObj.filename) || existing.filename || null,
            lastError: null,
            attempts,
            verifiedAt: now
          },
          $push: {
            events: eventEntry({ status: 'verify', timestamp: now, facilitator, retry: true })
          }
        }
        const updated = await model.findOneAndUpdate({ reference: ref }, update, { new: true })
        return {
          ok: true,
          replay: false,
          retry: true,
          reference: ref,
          record: updated || existing
        }
      }

      return {
        ok: false,
        replay: true,
        reference: ref,
        status: existing.status,
        record: existing,
        reason: `x402 payment reference ${ref} has already been used (status=${existing.status})`
      }
    }

    const data = this._buildRecordData({
      ...inObj,
      reference: ref,
      status: 'verify',
      consumed: false,
      now,
      events: [eventEntry({
        status: 'verify',
        timestamp: now,
        facilitator: inObj.facilitator
      })]
    })

    try {
      const record = await model.create(data)
      return { ok: true, replay: false, reference: ref, record }
    } catch (err) {
      // Duplicate key race: another request reserved the same reference.
      if (err?.code === 11000 || err?.codeName === 'DuplicateKey') {
        const record = await model.findOne({ reference: ref })
        return {
          ok: false,
          replay: true,
          reference: ref,
          status: record?.status,
          record,
          reason: `x402 payment reference ${ref} has already been used`
        }
      }
      throw err
    }
  }

  // Mark the payment consumed and link USDC-in -> BCH-out.
  async markSettled (inObj = {}) {
    const model = this._requireModel()
    const ref = this._resolveReference(inObj)
    if (!ref) {
      throw new Error('Cannot settle x402 payment: no payment reference/nonce.')
    }

    const now = new Date(this.nowFn())
    const existing = await model.findOne({ reference: ref })

    if (!existing) {
      const data = this._buildRecordData({
        ...inObj,
        reference: ref,
        status: 'settled',
        consumed: true,
        now,
        settledAt: now,
        consumedAt: now,
        events: [eventEntry({
          status: 'settled',
          timestamp: now,
          facilitator: inObj.facilitator,
          paymentTxid: inObj.paymentTxid,
          claimTxid: inObj.claimTxid
        })]
      })
      return model.create(data)
    }

    const facilitator = stringOrNull(inObj.facilitator) || stringOrNull(existing.facilitator)
    const paymentTxid = stringOrNull(inObj.paymentTxid) || existing.paymentTxid || null
    const claimTxid = stringOrNull(inObj.claimTxid) || existing.claimTxid || null

    const update = {
      $set: {
        status: 'settled',
        consumed: true,
        consumedAt: now,
        settledAt: now,
        facilitator,
        paymentTxid,
        claimTxid,
        cid: stringOrNull(inObj.cid) || existing.cid || null,
        filename: stringOrNull(inObj.filename) || existing.filename || null,
        lastError: null
      },
      $push: {
        events: eventEntry({
          status: 'settled',
          timestamp: now,
          facilitator,
          paymentTxid,
          claimTxid
        })
      }
    }

    const updated = await model.findOneAndUpdate({ reference: ref }, update, { new: true })
    return updated || existing
  }

  // Mark an attempt failed WITHOUT consuming the payment, so the same payment
  // reference can be retried after operator intervention.
  async markFailed (inObj = {}) {
    const model = this._requireModel()
    const ref = this._resolveReference(inObj)
    if (!ref) {
      throw new Error('Cannot record x402 payment failure: no payment reference/nonce.')
    }

    const now = new Date(this.nowFn())
    const existing = await model.findOne({ reference: ref })
    const error = errorMessage(inObj.error ?? inObj.lastError ?? 'unknown error')

    if (!existing) {
      const data = this._buildRecordData({
        ...inObj,
        reference: ref,
        status: 'failed',
        consumed: false,
        now,
        failedAt: now,
        lastError: error,
        events: [eventEntry({
          status: 'failed',
          timestamp: now,
          facilitator: inObj.facilitator,
          error
        })]
      })
      return model.create(data)
    }

    const facilitator = stringOrNull(inObj.facilitator) || stringOrNull(existing.facilitator)
    const update = {
      $set: {
        status: 'failed',
        consumed: false,
        consumedAt: null,
        failedAt: now,
        lastError: error,
        facilitator,
        paymentTxid: stringOrNull(inObj.paymentTxid) || existing.paymentTxid || null
      },
      $push: {
        events: eventEntry({
          status: 'failed',
          timestamp: now,
          facilitator,
          error,
          paymentTxid: inObj.paymentTxid
        })
      }
    }

    const updated = await model.findOneAndUpdate({ reference: ref }, update, { new: true })
    return updated || existing
  }

  async listRecords (filter = {}) {
    const model = this._requireModel()
    return model.find(filter)
  }

  // Delete ledger records older than the configured retention window.
  async prune (opts = {}) {
    const model = this._requireModel()
    const retentionDays = parsePositiveNumber(opts.retentionDays) || this.getRetentionDays()
    const nowMs = opts.now !== undefined ? Number(opts.now) : this.nowFn()
    const cutoff = new Date(nowMs - retentionDays * MS_PER_DAY)

    const result = await model.deleteMany({ createdAt: { $lt: cutoff } })
    const deletedCount = result?.deletedCount ?? 0

    if (deletedCount > 0) {
      console.log(`[x402] settlement ledger pruned ${deletedCount} record(s) older than ${cutoff.toISOString()} (retention ${retentionDays}d)`)
    }

    return { deletedCount, cutoff, retentionDays }
  }

  // Lazy, throttled prune intended for startup and periodic timers. Never
  // throws: a ledger prune failure must not block startup.
  async pruneIfDue (opts = {}) {
    const nowMs = opts.now !== undefined ? Number(opts.now) : this.nowFn()
    const intervalMs = this.getPruneIntervalMs()

    if (this.lastPruneAt && nowMs - this.lastPruneAt < intervalMs && !opts.force) {
      return { skipped: true, deletedCount: 0, reason: 'prune interval not elapsed' }
    }

    this.lastPruneAt = nowMs

    try {
      return await this.prune({ ...opts, now: nowMs })
    } catch (err) {
      console.error('[x402] settlement ledger prune failed: ', err.message || err)
      return { error: err.message || String(err), deletedCount: 0 }
    }
  }
}

export default SettlementLedger
