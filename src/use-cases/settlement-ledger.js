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
    A failed attempt before consumption (failurePhase 'fund' or legacy null) is
    recorded as `failed` and left unconsumed, so the same payment reference can
    be retried after operator intervention. A failure during the async pin claim
    (`claim_pending` -> `failed`, failurePhase 'claim') keeps the payment
    consumed: USDC already settled at the 202 and must never be re-charged.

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

// A failed record is reusable (payment reference may be charged again) only
// when the failure happened before the payment was consumed. Claim-phase
// failures keep consumed:true and must never be re-charged.
function isReusableFailedRecord (record) {
  if (!record) return false
  return record.status === 'failed' &&
    record.consumed !== true &&
    record.failurePhase !== 'claim'
}

function timestampMs (value) {
  if (!value) return 0
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? ms : 0
}

// Recency score for picking the newest funded record for a CID.
function claimRecordScore (record) {
  return Math.max(
    timestampMs(record.claimPendingAt),
    timestampMs(record.settledAt),
    timestampMs(record.failedAt),
    timestampMs(record.updatedAt),
    timestampMs(record.createdAt)
  )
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
    this.findByPaymentTxid = this.findByPaymentTxid.bind(this)
    this.findClaimByCid = this.findClaimByCid.bind(this)
    this.markClaimPending = this.markClaimPending.bind(this)
    this.markSettled = this.markSettled.bind(this)
    this.markClaimFailed = this.markClaimFailed.bind(this)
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
      claimPendingAt: inObj.claimPendingAt || (inObj.status === 'claim_pending' ? now : null),
      settledAt: inObj.settledAt || (inObj.status === 'settled' ? now : null),
      failedAt: inObj.failedAt || (inObj.status === 'failed' ? now : null),
      consumedAt: inObj.consumedAt || (inObj.consumed ? now : null),
      failurePhase: stringOrNull(inObj.failurePhase)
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

  // All ledger records that carry this BCH payment txid. Used by the public
  // pin-by-payment receipt lookup (GET /ipfs/pin-by-payment/:txid): a payment
  // the stager broadcast itself always has a ledger record linking the BCH
  // payment txid to the CID it funded.
  async findByPaymentTxid (paymentTxid) {
    const model = this._requireModel()
    if (!paymentTxid || typeof paymentTxid !== 'string') return []

    return model.find({ paymentTxid })
  }

  // Newest funded (has a paymentTxid) record for a CID, across all funded
  // statuses. Used by the claim-status endpoint and recovery-adjacent lookups.
  async findClaimByCid (cid) {
    const model = this._requireModel()
    if (!cid || typeof cid !== 'string') return null

    const records = await model.find({
      cid,
      status: { $in: ['verify', 'claim_pending', 'settled', 'failed'] }
    })

    const funded = (records || []).filter(rec => rec && rec.paymentTxid)
    if (!funded.length) return null

    let newest = funded[0]
    let newestScore = claimRecordScore(newest)
    for (let i = 1; i < funded.length; i++) {
      const score = claimRecordScore(funded[i])
      if (score > newestScore) {
        newest = funded[i]
        newestScore = score
      }
    }

    return newest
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

    const reusable = isReusableFailedRecord(record)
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
      if (isReusableFailedRecord(existing)) {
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

  // Transition verify -> claim_pending: the BCH funding tx is broadcast and
  // the handler will return 202, so USDC settles. Mark the payment consumed
  // and durably record the pending claim before returning to the caller.
  // A record already in claim_pending is an idempotent no-op.
  async markClaimPending (inObj = {}) {
    const model = this._requireModel()
    const ref = this._resolveReference(inObj)
    if (!ref) {
      throw new Error('Cannot record pending x402 claim: no payment reference/nonce.')
    }

    const now = new Date(this.nowFn())
    const existing = await model.findOne({ reference: ref })

    if (existing) {
      if (existing.status === 'claim_pending') return existing

      const facilitator = stringOrNull(inObj.facilitator) || stringOrNull(existing.facilitator)
      const paymentTxid = stringOrNull(inObj.paymentTxid) || existing.paymentTxid || null
      const update = {
        $set: {
          status: 'claim_pending',
          consumed: true,
          consumedAt: existing.consumedAt || now,
          facilitator,
          paymentTxid,
          claimPendingAt: now,
          cid: stringOrNull(inObj.cid) || existing.cid || null,
          filename: stringOrNull(inObj.filename) || existing.filename || null,
          lastError: null
        },
        $push: {
          events: eventEntry({
            status: 'claim_pending',
            timestamp: now,
            facilitator,
            paymentTxid
          })
        }
      }

      const updated = await model.findOneAndUpdate({ reference: ref }, update, { new: true })
      return updated || existing
    }

    const data = this._buildRecordData({
      ...inObj,
      reference: ref,
      status: 'claim_pending',
      consumed: true,
      now,
      claimPendingAt: now,
      consumedAt: now,
      events: [eventEntry({
        status: 'claim_pending',
        timestamp: now,
        facilitator: inObj.facilitator,
        paymentTxid: inObj.paymentTxid
      })]
    })
    return model.create(data)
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

  // Transition claim_pending -> failed after the async claim exhausted its
  // retries. The payment stays consumed (USDC already settled at the 202), so
  // the reference is never re-charged. paymentTxid and claimPendingAt are
  // preserved so an operator can re-run the claim with the same funding txid.
  async markClaimFailed (inObj = {}) {
    const model = this._requireModel()
    const ref = this._resolveReference(inObj)
    if (!ref) {
      throw new Error('Cannot record pending x402 claim failure: no payment reference/nonce.')
    }

    const now = new Date(this.nowFn())
    const existing = await model.findOne({ reference: ref })
    const error = errorMessage(inObj.error ?? inObj.lastError ?? 'unknown error')

    if (!existing) {
      const data = this._buildRecordData({
        ...inObj,
        reference: ref,
        status: 'failed',
        consumed: true,
        now,
        failedAt: now,
        consumedAt: now,
        lastError: error,
        failurePhase: 'claim',
        events: [eventEntry({
          status: 'failed',
          timestamp: now,
          facilitator: inObj.facilitator,
          error,
          paymentTxid: inObj.paymentTxid
        })]
      })
      return model.create(data)
    }

    const facilitator = stringOrNull(inObj.facilitator) || stringOrNull(existing.facilitator)
    const paymentTxid = stringOrNull(inObj.paymentTxid) || existing.paymentTxid || null
    const update = {
      $set: {
        status: 'failed',
        consumed: true,
        consumedAt: existing.consumedAt || now,
        failedAt: now,
        lastError: error,
        failurePhase: 'claim',
        facilitator,
        paymentTxid
      },
      $push: {
        events: eventEntry({
          status: 'failed',
          timestamp: now,
          facilitator,
          error,
          paymentTxid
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
