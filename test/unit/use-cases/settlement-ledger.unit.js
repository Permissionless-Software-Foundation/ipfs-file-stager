/* eslint-env mocha */
import { assert } from 'chai'

import adapters from '../mocks/adapters/index.js'
import { SettlementLedger } from '../../../src/use-cases/settlement-ledger.js'

function makePayment (overrides = {}) {
  return {
    x402Version: 2,
    scheme: 'exact',
    network: 'eip155:8453',
    amountAtomic: '11000',
    amountUsdc: 0.011,
    from: '0x' + 'b'.repeat(40),
    to: '0x' + 'a'.repeat(40),
    nonce: 'ledger-nonce-1',
    ...overrides
  }
}

describe('#settlement-ledger', () => {
  let uut
  const Model = adapters.localdb.X402Settlement
  let savedRetention

  beforeEach(() => {
    Model._reset()
    savedRetention = process.env.X402_LEDGER_RETENTION_DAYS
    delete process.env.X402_LEDGER_RETENTION_DAYS
    uut = new SettlementLedger({ adapters })
  })

  afterEach(() => {
    if (savedRetention === undefined) {
      delete process.env.X402_LEDGER_RETENTION_DAYS
    } else {
      process.env.X402_LEDGER_RETENTION_DAYS = savedRetention
    }
  })

  describe('#reservePayment', () => {
    it('records a verified payment with amount, payTo, facilitator and timestamp', async () => {
      const payment = makePayment()
      const result = await uut.reservePayment({
        payment,
        facilitator: 'cdp',
        cid: 'bafycid',
        filename: 'test.txt'
      })

      assert.isTrue(result.ok)
      assert.isFalse(result.replay)
      assert.equal(result.reference, 'ledger-nonce-1')
      assert.equal(result.record.status, 'verify')
      assert.isFalse(result.record.consumed)
      assert.equal(result.record.nonce, 'ledger-nonce-1')
      assert.equal(result.record.amountAtomic, '11000')
      assert.equal(result.record.amountUsdc, 0.011)
      assert.equal(result.record.payTo, payment.to)
      assert.equal(result.record.payer, payment.from)
      assert.equal(result.record.facilitator, 'cdp')
      assert.equal(result.record.cid, 'bafycid')
      assert.equal(result.record.filename, 'test.txt')
      assert.isArray(result.record.events)
      assert.lengthOf(result.record.events, 1)
      assert.equal(result.record.events[0].status, 'verify')
      assert.isNotNull(result.record.verifiedAt)
    })

    it('rejects a repeated payment reference (replay) without double-counting', async () => {
      await uut.reservePayment({ payment: makePayment(), facilitator: 'cdp' })

      const replay = await uut.reservePayment({ payment: makePayment(), facilitator: 'dexter' })
      assert.isFalse(replay.ok)
      assert.isTrue(replay.replay)
      assert.include(replay.reason, 'already been used')
      assert.equal(replay.record.facilitator, 'cdp')

      const records = await uut.listRecords()
      assert.lengthOf(records, 1)
    })

    it('rejects an explicit reference override that duplicates a payment', async () => {
      await uut.reservePayment({ reference: 'ref-1', payment: makePayment({ nonce: 'other' }) })
      const replay = await uut.reservePayment({ reference: 'ref-1', payment: makePayment({ nonce: 'third' }) })
      assert.isFalse(replay.ok)
      assert.isTrue(replay.replay)
    })

    it('throws when no payment reference can be determined', async () => {
      try {
        await uut.reservePayment({ payment: {} })
        assert.fail('expected throw')
      } catch (err) {
        assert.include(err.message, 'no payment reference/nonce')
      }
    })

    it('returns replay on a duplicate-key race from the unique index', async () => {
      const originalCreate = Model.create
      const originalFindOne = Model.findOne

      // Simulate a concurrent insert: findOne sees nothing, but create hits the
      // unique index because another request wrote the record first.
      Model.findOne = async () => null
      Model.create = async (data) => {
        await originalCreate.call(Model, data)
        const err = new Error('E11000 duplicate key error')
        err.code = 11000
        throw err
      }

      try {
        await originalCreate.call(Model, {
          reference: 'race-nonce',
          status: 'verify',
          events: []
        })
        const result = await uut.reservePayment({
          payment: makePayment({ nonce: 'race-nonce' })
        })
        assert.isFalse(result.ok)
        assert.isTrue(result.replay)
      } finally {
        Model.create = originalCreate
        Model.findOne = originalFindOne
      }
    })

    it('throws when the ledger model is unavailable (fail closed)', async () => {
      const noModel = new SettlementLedger({ adapters: { localdb: {} } })
      try {
        await noModel.reservePayment({ payment: makePayment() })
        assert.fail('expected throw')
      } catch (err) {
        assert.equal(err.code, 'X402_LEDGER_UNAVAILABLE')
      }
    })

    it('rejects a claim_pending reference without re-charging', async () => {
      const payment = makePayment({ nonce: 'pending-reserve' })
      await uut.reservePayment({ payment })
      await uut.markClaimPending({ payment, paymentTxid: 'fund-tx' })

      const replay = await uut.reservePayment({ payment })
      assert.isFalse(replay.ok)
      assert.isTrue(replay.replay)
      assert.equal(replay.status, 'claim_pending')
    })

    it('rejects a claim-failed (consumed:true) reference without re-charging', async () => {
      const payment = makePayment({ nonce: 'claim-failed-reserve' })
      await uut.reservePayment({ payment })
      await uut.markClaimPending({ payment, paymentTxid: 'fund-tx' })
      await uut.markClaimFailed({ payment, paymentTxid: 'fund-tx', error: 'exhausted' })

      const replay = await uut.reservePayment({ payment })
      assert.isFalse(replay.ok)
      assert.isTrue(replay.replay)
      assert.equal(replay.status, 'failed')
    })

    it('rejects a failed record flagged failurePhase:claim even if consumed is missing', async () => {
      await Model.create({
        reference: 'legacy-claim-failed',
        status: 'failed',
        failurePhase: 'claim',
        paymentTxid: 'fund-tx',
        events: []
      })
      const replay = await uut.reservePayment({ reference: 'legacy-claim-failed' })
      assert.isFalse(replay.ok)
      assert.isTrue(replay.replay)
    })
  })

  describe('#checkPayment', () => {
    it('allows a payment reference that has not been seen', async () => {
      const check = await uut.checkPayment({ payment: makePayment() })
      assert.isTrue(check.allowed)
      assert.isFalse(check.replay)
      assert.isNull(check.record)
    })

    it('flags a reserved (verify) or settled payment as replay', async () => {
      await uut.reservePayment({ payment: makePayment() })
      const check = await uut.checkPayment({ payment: makePayment() })
      assert.isFalse(check.allowed)
      assert.isTrue(check.replay)
      assert.equal(check.status, 'verify')
    })

    it('allows retry of a failed payment', async () => {
      await uut.reservePayment({ payment: makePayment() })
      await uut.markFailed({ payment: makePayment(), error: new Error('claim failed') })

      const check = await uut.checkPayment({ payment: makePayment() })
      assert.isTrue(check.allowed)
      assert.isFalse(check.replay)
      assert.equal(check.record.status, 'failed')
    })

    it('reports not allowed when there is no reference', async () => {
      const check = await uut.checkPayment({ payment: {} })
      assert.isFalse(check.allowed)
      assert.include(check.reason, 'could not determine')
    })

    it('rejects a claim_pending reference as replay', async () => {
      const payment = makePayment({ nonce: 'pending-check' })
      await uut.reservePayment({ payment })
      await uut.markClaimPending({ payment, paymentTxid: 'fund-tx' })

      const check = await uut.checkPayment({ payment })
      assert.isFalse(check.allowed)
      assert.isTrue(check.replay)
      assert.equal(check.status, 'claim_pending')
    })

    it('rejects a claim-failed (consumed) reference as replay', async () => {
      const payment = makePayment({ nonce: 'claim-failed-check' })
      await uut.reservePayment({ payment })
      await uut.markClaimPending({ payment, paymentTxid: 'fund-tx' })
      await uut.markClaimFailed({ payment, paymentTxid: 'fund-tx', error: 'exhausted' })

      const check = await uut.checkPayment({ payment })
      assert.isFalse(check.allowed)
      assert.isTrue(check.replay)
      assert.equal(check.status, 'failed')
    })
  })

  describe('#markSettled', () => {
    it('consumes the payment and links USDC-in to BCH-out txids', async () => {
      const payment = makePayment()
      await uut.reservePayment({ payment, facilitator: 'cdp' })

      const settled = await uut.markSettled({
        payment,
        paymentTxid: 'bch-payment-txid',
        claimTxid: 'bch-claim-txid',
        facilitator: 'cdp'
      })

      assert.equal(settled.status, 'settled')
      assert.isTrue(settled.consumed)
      assert.equal(settled.reference, 'ledger-nonce-1')
      assert.equal(settled.paymentTxid, 'bch-payment-txid')
      assert.equal(settled.claimTxid, 'bch-claim-txid')
      assert.isNotNull(settled.settledAt)
      assert.isNotNull(settled.consumedAt)
      assert.lengthOf(settled.events, 2)
      assert.equal(settled.events[1].status, 'settled')
      assert.equal(settled.events[1].claimTxid, 'bch-claim-txid')

      const replay = await uut.reservePayment({ payment })
      assert.isFalse(replay.ok)
      assert.isTrue(replay.replay)
      assert.equal(replay.status, 'settled')
    })

    it('creates a settled record when there was no prior reservation', async () => {
      const settled = await uut.markSettled({
        payment: makePayment({ nonce: 'direct-settle' }),
        paymentTxid: 'p-tx',
        claimTxid: 'c-tx',
        facilitator: 'dexter'
      })

      assert.equal(settled.status, 'settled')
      assert.isTrue(settled.consumed)
      assert.equal(settled.facilitator, 'dexter')
      assert.equal(settled.claimTxid, 'c-tx')
    })

    it('throws without a payment reference', async () => {
      try {
        await uut.markSettled({ payment: {} })
        assert.fail('expected throw')
      } catch (err) {
        assert.include(err.message, 'no payment reference/nonce')
      }
    })

    it('settles a claim_pending record and preserves claimPendingAt', async () => {
      const payment = makePayment({ nonce: 'pending-settle' })
      await uut.reservePayment({ payment, facilitator: 'cdp' })
      const pending = await uut.markClaimPending({
        payment,
        paymentTxid: 'fund-tx',
        cid: 'cid-p',
        facilitator: 'cdp'
      })

      const settled = await uut.markSettled({
        payment,
        paymentTxid: 'fund-tx',
        claimTxid: 'claim-tx',
        facilitator: 'cdp'
      })

      assert.equal(settled.status, 'settled')
      assert.equal(settled.consumed, true)
      assert.equal(settled.paymentTxid, 'fund-tx')
      assert.equal(settled.claimTxid, 'claim-tx')
      assert.equal(settled.claimPendingAt.getTime(), pending.claimPendingAt.getTime())
      assert.isNotNull(settled.settledAt)
      assert.equal(settled.lastError, null)
    })
  })

  describe('#markClaimPending', () => {
    it('marks a reserved payment claim_pending, consumed, with funding txid and event', async () => {
      const payment = makePayment()
      await uut.reservePayment({ payment, facilitator: 'cdp' })

      const pending = await uut.markClaimPending({
        payment,
        paymentTxid: 'bch-funding-txid',
        cid: 'bafycid',
        filename: 'test.txt',
        facilitator: 'cdp'
      })

      assert.equal(pending.status, 'claim_pending')
      assert.isTrue(pending.consumed)
      assert.isNotNull(pending.consumedAt)
      assert.isNotNull(pending.claimPendingAt)
      assert.equal(pending.paymentTxid, 'bch-funding-txid')
      assert.equal(pending.cid, 'bafycid')
      assert.equal(pending.filename, 'test.txt')
      assert.equal(pending.lastError, null)
      assert.lengthOf(pending.events, 2)
      assert.equal(pending.events[1].status, 'claim_pending')
      assert.equal(pending.events[1].paymentTxid, 'bch-funding-txid')
    })

    it('creates a claim_pending record when there was no prior reservation', async () => {
      const pending = await uut.markClaimPending({
        reference: 'direct-pending',
        paymentTxid: 'fund-tx',
        cid: 'cid-direct',
        facilitator: 'dexter'
      })

      assert.equal(pending.reference, 'direct-pending')
      assert.equal(pending.status, 'claim_pending')
      assert.isTrue(pending.consumed)
      assert.isNotNull(pending.claimPendingAt)
      assert.equal(pending.paymentTxid, 'fund-tx')
      assert.equal(pending.facilitator, 'dexter')
      assert.lengthOf(pending.events, 1)
      assert.equal(pending.events[0].status, 'claim_pending')
    })

    it('is idempotent when already claim_pending', async () => {
      const payment = makePayment({ nonce: 'idempotent-pending' })
      await uut.reservePayment({ payment })
      const first = await uut.markClaimPending({
        payment,
        paymentTxid: 'fund-tx',
        facilitator: 'cdp'
      })

      const second = await uut.markClaimPending({
        payment,
        paymentTxid: 'fund-tx',
        facilitator: 'cdp'
      })

      assert.equal(second.status, 'claim_pending')
      assert.equal(second.claimPendingAt.getTime(), first.claimPendingAt.getTime())
      assert.lengthOf(second.events, 2)
    })

    it('throws without a payment reference', async () => {
      try {
        await uut.markClaimPending({ payment: {} })
        assert.fail('expected throw')
      } catch (err) {
        assert.include(err.message, 'no payment reference/nonce')
      }
    })
  })

  describe('#markClaimFailed', () => {
    it('fails a claim_pending record while keeping the payment consumed and funded', async () => {
      const payment = makePayment({ nonce: 'claim-failed-ref' })
      await uut.reservePayment({ payment, facilitator: 'cdp' })
      const pending = await uut.markClaimPending({
        payment,
        paymentTxid: 'fund-tx',
        cid: 'cid-cf',
        facilitator: 'cdp'
      })

      const failed = await uut.markClaimFailed({
        payment,
        paymentTxid: 'fund-tx',
        error: new Error('claim retries exhausted'),
        facilitator: 'cdp'
      })

      assert.equal(failed.status, 'failed')
      assert.isTrue(failed.consumed)
      assert.equal(failed.consumedAt.getTime(), pending.consumedAt.getTime())
      assert.equal(failed.paymentTxid, 'fund-tx')
      assert.equal(failed.failurePhase, 'claim')
      assert.equal(failed.lastError, 'claim retries exhausted')
      assert.isNotNull(failed.failedAt)
      assert.equal(failed.claimPendingAt.getTime(), pending.claimPendingAt.getTime())
      const lastEvent = failed.events[failed.events.length - 1]
      assert.equal(lastEvent.status, 'failed')
      assert.equal(lastEvent.error, 'claim retries exhausted')
      assert.equal(lastEvent.paymentTxid, 'fund-tx')
    })

    it('creates a consumed claim-failed record when there was no prior reservation', async () => {
      const failed = await uut.markClaimFailed({
        reference: 'direct-claim-failed',
        paymentTxid: 'fund-tx',
        error: 'boom'
      })

      assert.equal(failed.status, 'failed')
      assert.isTrue(failed.consumed)
      assert.equal(failed.failurePhase, 'claim')
      assert.equal(failed.paymentTxid, 'fund-tx')
      assert.equal(failed.lastError, 'boom')
    })

    it('throws without a payment reference', async () => {
      try {
        await uut.markClaimFailed({ payment: {} })
        assert.fail('expected throw')
      } catch (err) {
        assert.include(err.message, 'no payment reference/nonce')
      }
    })
  })

  describe('#findByCid', () => {
    it('returns only the records for the requested CID', async () => {
      await uut.reservePayment({ payment: makePayment({ nonce: 'n1' }), cid: 'cid-a' })
      await uut.reservePayment({ payment: makePayment({ nonce: 'n2' }), cid: 'cid-b' })
      await uut.markSettled({
        reference: 'n1',
        cid: 'cid-a',
        claimTxid: 'claim-a',
        paymentTxid: 'pay-a'
      })

      const all = await uut.findByCid('cid-a')
      assert.lengthOf(all, 1)
      assert.equal(all[0].reference, 'n1')
      assert.equal(all[0].claimTxid, 'claim-a')

      const settled = await uut.findByCid('cid-a', { status: 'settled' })
      assert.lengthOf(settled, 1)

      const none = await uut.findByCid('cid-a', { status: 'failed' })
      assert.lengthOf(none, 0)
    })

    it('returns an empty list for a missing/invalid cid', async () => {
      assert.deepEqual(await uut.findByCid(''), [])
      assert.deepEqual(await uut.findByCid(null), [])
    })

    it('passes through a $in status filter', async () => {
      const p1 = makePayment({ nonce: 'in-1' })
      await uut.reservePayment({ payment: p1, cid: 'cid-in' })
      await uut.markClaimPending({ payment: p1, paymentTxid: 'pay-1', cid: 'cid-in' })

      const p2 = makePayment({ nonce: 'in-2' })
      await uut.reservePayment({ payment: p2, cid: 'cid-in' })
      await uut.markFailed({ payment: p2, cid: 'cid-in', error: 'pre-broadcast' })

      const matched = await uut.findByCid('cid-in', {
        status: { $in: ['settled', 'claim_pending'] }
      })
      assert.lengthOf(matched, 1)
      assert.equal(matched[0].reference, 'in-1')
      assert.equal(matched[0].status, 'claim_pending')
    })
  })

  describe('#findClaimByCid', () => {
    it('picks the newest funded record and ignores pre-broadcast failures', async () => {
      const old = new Date(Date.now() - 60 * 60 * 1000)
      const mid = new Date(Date.now() - 30 * 60 * 1000)
      const fresh = new Date(Date.now() - 60 * 1000)

      await Model.create({
        reference: 'old-settled',
        status: 'settled',
        consumed: true,
        cid: 'cid-newest',
        paymentTxid: 'pay-old',
        claimTxid: 'claim-old',
        settledAt: old,
        createdAt: old,
        updatedAt: old,
        events: []
      })
      await Model.create({
        reference: 'new-pending',
        status: 'claim_pending',
        consumed: true,
        cid: 'cid-newest',
        paymentTxid: 'pay-new',
        claimPendingAt: fresh,
        createdAt: fresh,
        updatedAt: fresh,
        events: []
      })
      await Model.create({
        reference: 'prebroadcast-failed',
        status: 'failed',
        consumed: false,
        cid: 'cid-newest',
        paymentTxid: null,
        failedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
        events: []
      })
      await Model.create({
        reference: 'mid-settled',
        status: 'settled',
        consumed: true,
        cid: 'cid-newest',
        paymentTxid: 'pay-mid',
        settledAt: mid,
        createdAt: mid,
        updatedAt: mid,
        events: []
      })

      const claim = await uut.findClaimByCid('cid-newest')
      assert.equal(claim.reference, 'new-pending')
      assert.equal(claim.status, 'claim_pending')
      assert.equal(claim.paymentTxid, 'pay-new')
    })

    it('returns null when no funded record exists for the CID', async () => {
      await Model.create({
        reference: 'prebroadcast-only',
        status: 'failed',
        consumed: false,
        cid: 'cid-empty',
        paymentTxid: null,
        events: []
      })

      assert.isNull(await uut.findClaimByCid('cid-empty'))
      assert.isNull(await uut.findClaimByCid('cid-unknown'))
      assert.isNull(await uut.findClaimByCid(''))
      assert.isNull(await uut.findClaimByCid(null))
    })
  })

  describe('#markFailed', () => {
    it('marks the attempt failed without consuming the payment so it can be retried', async () => {
      const payment = makePayment()
      await uut.reservePayment({ payment, facilitator: 'cdp' })

      const failed = await uut.markFailed({
        payment,
        error: new Error('claim tx not indexed'),
        paymentTxid: 'bch-funding-txid'
      })

      assert.equal(failed.status, 'failed')
      assert.isFalse(failed.consumed)
      assert.equal(failed.lastError, 'claim tx not indexed')
      assert.equal(failed.paymentTxid, 'bch-funding-txid')
      assert.isNotNull(failed.failedAt)
      assert.lengthOf(failed.events, 2)

      // Retry with the same payment reference is allowed and increments attempts.
      const retry = await uut.reservePayment({ payment, facilitator: 'dexter' })
      assert.isTrue(retry.ok)
      assert.isTrue(retry.retry)
      assert.isFalse(retry.replay)
      assert.equal(retry.record.status, 'verify')
      assert.equal(retry.record.attempts, 2)
      assert.equal(retry.record.facilitator, 'dexter')
      assert.lengthOf(retry.record.events, 3)
      assert.isTrue(retry.record.events[2].retry)
    })

    it('creates a failed record when there was no prior reservation', async () => {
      const failed = await uut.markFailed({
        payment: makePayment({ nonce: 'direct-fail' }),
        error: 'boom'
      })
      assert.equal(failed.status, 'failed')
      assert.isFalse(failed.consumed)
      assert.equal(failed.lastError, 'boom')
    })

    it('throws without a payment reference', async () => {
      try {
        await uut.markFailed({ payment: {} })
        assert.fail('expected throw')
      } catch (err) {
        assert.include(err.message, 'no payment reference/nonce')
      }
    })
  })

  describe('#prune / #pruneIfDue', () => {
    it('defaults to 90 days retention and honors the env override', () => {
      assert.equal(uut.getRetentionDays(), 90)
      process.env.X402_LEDGER_RETENTION_DAYS = '7'
      assert.equal(uut.getRetentionDays(), 7)
      process.env.X402_LEDGER_RETENTION_DAYS = 'bogus'
      assert.equal(uut.getRetentionDays(), 90)
    })

    it('deletes only records older than the retention window', async () => {
      const now = Date.now()
      const old = new Date(now - 100 * 24 * 60 * 60 * 1000)
      const fresh = new Date(now - 1 * 24 * 60 * 60 * 1000)

      await Model.create({
        reference: 'old-record',
        status: 'settled',
        consumed: true,
        createdAt: old,
        events: []
      })
      await Model.create({
        reference: 'fresh-record',
        status: 'settled',
        consumed: true,
        createdAt: fresh,
        events: []
      })

      const result = await uut.prune({ now })
      assert.equal(result.deletedCount, 1)
      assert.equal(result.retentionDays, 90)

      const remaining = await uut.listRecords()
      assert.lengthOf(remaining, 1)
      assert.equal(remaining[0].reference, 'fresh-record')
    })

    it('prunes lazily on first call and throttles subsequent calls', async () => {
      const first = await uut.pruneIfDue({ now: 1000 })
      assert.equal(first.deletedCount, 0)

      const second = await uut.pruneIfDue({ now: 2000 })
      assert.isTrue(second.skipped)

      const forced = await uut.pruneIfDue({ now: 2000, force: true })
      assert.isFalse(Boolean(forced.skipped))
    })

    it('never throws from pruneIfDue when the model is missing', async () => {
      const noModel = new SettlementLedger({ adapters: { localdb: {} } })
      const result = await noModel.pruneIfDue({ now: Date.now() })
      assert.include(result.error, 'not available')
    })
  })
})
