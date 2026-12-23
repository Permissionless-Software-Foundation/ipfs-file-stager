/*
  Background pin-claim runner for the x402 async paid-pin-claim flow.

  Option B (fund sync, claim async): the request handler broadcasts the BCH
  funding tx, records the payment as `claim_pending` in the settlement ledger,
  and returns 202 immediately so the x402 middleware can settle the USDC
  payment. The actual pin claim (broadcast + retries) happens here, detached
  from the request, and the ledger is updated to `settled` (with the claimTxid)
  or `failed` with failurePhase 'claim' when the retries are exhausted.

  The runner is in-process only (single stager instance assumption, same as
  fundingLocks / utxoCache in IpfsUseCases). Jobs are deduped by payment
  reference in `inFlight`, shared between live enqueues and boot recovery.

  Boot recovery (`recoverPending`) scans the ledger for `claim_pending` records
  left over from a crash/restart:
    - adopt an already-existing claim via the pin-service/ledger (markSettled)
    - expire records older than the pending-claim TTL (markClaimFailed)
    - otherwise resume the claim with the stored paymentTxid (never re-funds)

  Every method is safe to call when nothing was ever enqueued: there are no
  claim_pending records, so recovery is a no-op.
*/

// Local libraries
import config from '../../config/index.js'

const DEFAULT_ASYNC_CLAIM_START_DELAY_MS = 1500
const DEFAULT_PENDING_CLAIM_DEDUPE_TTL_MS = 2 * 60 * 60 * 1000

function parseNonNegativeNumber (value) {
  if (value === undefined || value === null || value === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function parsePositiveNumber (value) {
  if (value === undefined || value === null || value === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function timestampMs (value) {
  if (!value) return null
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime()
  return Number.isFinite(ms) ? ms : null
}

function errorMessage (err) {
  if (!err) return 'unknown error'
  return String(err.message || err)
}

export class X402ClaimRunner {
  constructor (localConfig = {}) {
    this.ipfs = localConfig.ipfsUseCases || localConfig.ipfs || null
    this.settlementLedger = localConfig.settlementLedger || null
    this.config = localConfig.config || config
    this.nowFn = localConfig.nowFn || (() => Date.now())
    this.sleep = localConfig.sleep || ((ms) => new Promise(resolve => setTimeout(resolve, ms)))
    this.logger = localConfig.logger || console

    // Jobs in flight, keyed by payment reference (dedupe between live enqueues
    // and boot recovery).
    this.inFlight = new Map()

    this.enqueue = this.enqueue.bind(this)
    this._run = this._run.bind(this)
    this._adoptExistingClaim = this._adoptExistingClaim.bind(this)
    this._delayBeforeStart = this._delayBeforeStart.bind(this)
    this.recoverPending = this.recoverPending.bind(this)
  }

  _log (message) {
    if (this.logger && typeof this.logger.log === 'function') this.logger.log(message)
  }

  _warn (message) {
    if (this.logger && typeof this.logger.warn === 'function') this.logger.warn(message)
    else this._log(message)
  }

  _error (message) {
    if (this.logger && typeof this.logger.error === 'function') this.logger.error(message)
    else this._log(message)
  }

  // Optional delay before the background claim starts, giving the x402
  // middleware's processSettlement() time to finish. 0 disables the delay.
  _getStartDelayMs () {
    const configured = parseNonNegativeNumber(this.config?.x402?.asyncClaimStartDelayMs)
    return configured ?? DEFAULT_ASYNC_CLAIM_START_DELAY_MS
  }

  _getPendingClaimTtlMs () {
    if (this.ipfs && typeof this.ipfs._getPendingClaimDedupeTtlMs === 'function') {
      const ttl = parsePositiveNumber(this.ipfs._getPendingClaimDedupeTtlMs())
      if (ttl) return ttl
    }
    return parsePositiveNumber(this.config?.x402?.pendingClaimDedupeTtlMs) ??
      DEFAULT_PENDING_CLAIM_DEDUPE_TTL_MS
  }

  async _delayBeforeStart () {
    const delayMs = this._getStartDelayMs()
    if (!(delayMs > 0)) return
    await this.sleep(delayMs)
  }

  // Fire-and-forget enqueue. Synchronous: schedules the work in a detached
  // promise so the request handler can return 202 immediately. Deduped by
  // payment reference (or paymentTxid/cid when the reference is missing).
  enqueue (inObj = {}) {
    const job = {
      cid: inObj.cid,
      filename: inObj.filename,
      reference: inObj.reference || null,
      paymentTxid: inObj.paymentTxid || null,
      claimPendingAt: inObj.claimPendingAt || null
    }

    const key = job.reference || job.paymentTxid || job.cid
    if (!key) {
      this._warn('[x402] async claim enqueue skipped: no reference, paymentTxid, or cid')
      return null
    }
    if (this.inFlight.has(key)) return this.inFlight.get(key)

    const promise = Promise.resolve()
      .then(() => this._delayBeforeStart())
      .then(() => this._run(job))
      .catch((err) => {
        // _run never throws, but never leave an unhandled rejection either.
        this._error(`[x402] async claim runner unexpected error for ${key}: ${errorMessage(err)}`)
      })
      .finally(() => {
        this.inFlight.delete(key)
      })

    this.inFlight.set(key, promise)
    return promise
  }

  // Adoption check: has a claim for this CID already been broadcast (pin-status
  // confirmed, or a settled ledger record with a claimTxid from a previous
  // run)? If so, mark the payment settled with that claimTxid instead of
  // broadcasting a second claim. A `claimPending` result WITHOUT a claimTxid is
  // this record's own pending state, not an external claim, so it is not
  // adopted.
  async _adoptExistingClaim (inObj = {}) {
    const { cid, reference, paymentTxid } = inObj
    if (!cid || typeof cid !== 'string') return false
    if (!this.ipfs || typeof this.ipfs.checkAlreadyPinned !== 'function') return false

    let existing
    try {
      existing = await this.ipfs.checkAlreadyPinned({ cid })
    } catch (err) {
      this._warn(`[x402] async claim adoption check failed for ${cid}: ${errorMessage(err)}`)
      return false
    }

    if (!existing || typeof existing !== 'object') return false
    const claimTxid = typeof existing.claimTxid === 'string' ? existing.claimTxid.trim() : ''
    if (!claimTxid) return false

    await this.settlementLedger.markSettled({
      reference,
      paymentTxid,
      claimTxid
    })

    this._log(
      `[x402] async claim adopted existing claim cid=${cid} reference=${reference} ` +
      `paymentTxid=${paymentTxid} claimTxid=${claimTxid}`
    )
    return true
  }

  // Run one claim job: adopt an existing claim if present, otherwise call the
  // existing retry envelope (`_createPinClaimWithRetry`) and record the result
  // in the ledger. Never throws.
  async _run (job = {}) {
    const { cid, filename, reference, paymentTxid } = job
    const startMs = this.nowFn()

    try {
      if (!cid || !paymentTxid) {
        const reason = !cid
          ? 'claim job has no cid'
          : 'claim job has no paymentTxid'
        await this._markClaimFailed({ reference, paymentTxid, error: reason })
        this._error(`[x402] async claim exhausted reference=${reference} paymentTxid=${paymentTxid || 'none'} reason=${reason}`)
        return
      }

      // TTL expiry: do not reclaim a stale funded payment; adopt first if a
      // claim exists, otherwise mark it failed so operator intervention can
      // re-run createPinClaim with the stored paymentTxid.
      const pendingAtMs = timestampMs(job.claimPendingAt)
      if (pendingAtMs !== null && (this.nowFn() - pendingAtMs) > this._getPendingClaimTtlMs()) {
        const adopted = await this._adoptExistingClaim({ cid, reference, paymentTxid })
        if (adopted) return
        const reason = 'pending claim expired'
        await this._markClaimFailed({ reference, paymentTxid, error: reason })
        this._error(
          `[x402] async claim expired cid=${cid} reference=${reference} paymentTxid=${paymentTxid}`
        )
        return
      }

      // Adopt an external/previous claim before broadcasting a new one
      // (prevents a second claim tx after a crash between broadcast and ledger
      // settled write).
      let adopted = false
      try {
        adopted = await this._adoptExistingClaim({ cid, reference, paymentTxid })
      } catch (err) {
        this._error(
          `[x402] async claim adoption failed for cid=${cid} reference=${reference}: ${errorMessage(err)}`
        )
      }
      if (adopted) return

      let claim
      try {
        claim = await this.ipfs._createPinClaimWithRetry({ cid, filename, paymentTxid })
      } catch (err) {
        const reason = errorMessage(err)
        await this._markClaimFailed({ reference, paymentTxid, error: err })
        this._error(
          `[x402] async claim exhausted cid=${cid} reference=${reference} ` +
          `paymentTxid=${paymentTxid}: ${reason}`
        )
        return
      }

      const claimTxid = claim?.claimTxid || null
      try {
        await this.settlementLedger.markSettled({
          reference,
          paymentTxid,
          claimTxid
        })
      } catch (err) {
        // The claim was broadcast; the ledger still says claim_pending. Boot
        // recovery will adopt it via pin-status/ledger on next start. Log loudly.
        this._error(
          `[x402] async claim broadcast but markSettled failed cid=${cid} reference=${reference} ` +
          `paymentTxid=${paymentTxid} claimTxid=${claimTxid || 'none'}: ${errorMessage(err)}`
        )
        return
      }

      const totalMs = this.nowFn() - startMs
      this._log(
        `[x402] async claim timing cid=${cid} reference=${reference} ` +
        `paymentTxid=${paymentTxid} claimTxid=${claimTxid || 'none'} ` +
        `total=${totalMs} ok=true`
      )
    } catch (err) {
      this._error(
        `[x402] async claim runner failed cid=${job.cid} reference=${job.reference}: ${errorMessage(err)}`
      )
    }
  }

  async _markClaimFailed (inObj = {}) {
    try {
      await this.settlementLedger.markClaimFailed({
        reference: inObj.reference,
        paymentTxid: inObj.paymentTxid,
        error: inObj.error
      })
    } catch (err) {
      this._error(
        `[x402] async claim failed to mark ledger claim-failed reference=${inObj.reference}: ${errorMessage(err)}`
      )
    }
  }

  // Boot-time crash recovery. Idempotent, never throws. Resumes or fails any
  // claim_pending ledger records left over from a previous process.
  async recoverPending () {
    const summary = { scanned: 0, resumed: 0, failed: 0, adopted: 0, skipped: 0 }

    try {
      if (!this.settlementLedger || typeof this.settlementLedger.listRecords !== 'function') {
        return summary
      }

      const records = await this.settlementLedger.listRecords({ status: 'claim_pending' })
      if (!Array.isArray(records) || records.length === 0) return summary

      for (const record of records) {
        if (!record || typeof record !== 'object') continue
        summary.scanned++

        const reference = record.reference || null
        const key = reference || record.paymentTxid || record.cid
        if (key && this.inFlight.has(key)) {
          summary.skipped++
          continue
        }

        try {
          const cid = record.cid
          const paymentTxid = record.paymentTxid || null

          // Missing funding txid: nothing can be claimed. Adopt if a claim
          // somehow exists, otherwise mark it failed with failurePhase 'claim'.
          if (!paymentTxid) {
            let adopted = false
            try {
              adopted = await this._adoptExistingClaim({ cid, reference, paymentTxid })
            } catch (err) {
              this._warn(`[x402] async claim recovery adoption failed for ${reference}: ${errorMessage(err)}`)
            }
            if (adopted) {
              summary.adopted++
              continue
            }
            await this._markClaimFailed({
              reference,
              paymentTxid: null,
              error: 'claim_pending record has no paymentTxid'
            })
            summary.failed++
            this._error(`[x402] async claim recovery: claim_pending record ${reference} has no paymentTxid`)
            continue
          }

          // TTL window: reuse the single pending-claim TTL. A stale pending
          // record is adopted if a claim exists, else marked failed rather than
          // blindly re-claimed.
          const pendingAtMs = timestampMs(record.claimPendingAt) ??
            timestampMs(record.updatedAt) ??
            timestampMs(record.createdAt)
          const ttlMs = this._getPendingClaimTtlMs()
          if (pendingAtMs !== null && (this.nowFn() - pendingAtMs) > ttlMs) {
            let adopted = false
            try {
              adopted = await this._adoptExistingClaim({ cid, reference, paymentTxid })
            } catch (err) {
              this._warn(`[x402] async claim recovery adoption failed for ${reference}: ${errorMessage(err)}`)
            }
            if (adopted) {
              summary.adopted++
              continue
            }
            await this._markClaimFailed({
              reference,
              paymentTxid,
              error: 'pending claim expired across restart'
            })
            summary.failed++
            this._error(
              `[x402] async claim recovery expired cid=${cid} reference=${reference} ` +
              `paymentTxid=${paymentTxid} (older than ${ttlMs}ms)`
            )
            continue
          }

          // Resume the claim with the stored paymentTxid (never re-funds).
          this.enqueue({
            cid,
            filename: record.filename,
            reference,
            paymentTxid,
            claimPendingAt: record.claimPendingAt || record.updatedAt || record.createdAt || null
          })
          summary.resumed++
          this._log(
            `[x402] async claim recovery resuming cid=${cid} reference=${reference} paymentTxid=${paymentTxid}`
          )
        } catch (err) {
          // One bad record must never abort recovery of the rest.
          this._error(`[x402] async claim recovery failed for record ${record?.reference}: ${errorMessage(err)}`)
        }
      }

      return summary
    } catch (err) {
      // Never throw: a recovery failure must not block startup.
      this._error(`[x402] async claim recovery failed: ${errorMessage(err)}`)
      return summary
    }
  }
}

export default X402ClaimRunner
