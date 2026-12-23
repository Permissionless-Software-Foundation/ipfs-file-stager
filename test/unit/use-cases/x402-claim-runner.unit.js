/* eslint-env mocha */
import { assert } from 'chai'
import sinon from 'sinon'

import adapters from '../mocks/adapters/index.js'
import { SettlementLedger } from '../../../src/use-cases/settlement-ledger.js'
import { X402ClaimRunner } from '../../../src/use-cases/x402-claim-runner.js'

const CID = 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m'
const REFERENCE = 'runner-nonce-1'
const PAYMENT_TXID = 'be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c'
const CLAIM_TXID = 'aa4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c'
const TTL_MS = 60 * 60 * 1000

function makeLogger () {
  return {
    log: sinon.stub(),
    warn: sinon.stub(),
    error: sinon.stub()
  }
}

describe('#x402-claim-runner', () => {
  let ledger
  let ipfs
  let runner
  let logger
  let sandbox
  let now

  const Model = adapters.localdb.X402Settlement

  const makeIpfs = () => ({
    checkAlreadyPinned: sandbox.stub().resolves(null),
    _createPinClaimWithRetry: sandbox.stub().resolves({ claimTxid: CLAIM_TXID }),
    _getPendingClaimDedupeTtlMs: () => TTL_MS
  })

  const makeRunner = (opts = {}) => new X402ClaimRunner({
    ipfsUseCases: opts.ipfs || ipfs,
    settlementLedger: opts.settlementLedger || ledger,
    config: { x402: { asyncClaimStartDelayMs: 0 } },
    nowFn: () => now,
    sleep: sandbox.stub().resolves(),
    logger: opts.logger || logger
  })

  const seedPending = async (overrides = {}) => {
    const reference = overrides.reference || REFERENCE
    const cid = overrides.cid || CID
    await ledger.reservePayment({ reference, cid, filename: 'test.txt' })
    await ledger.markClaimPending({
      reference,
      paymentTxid: overrides.paymentTxid === undefined ? PAYMENT_TXID : overrides.paymentTxid,
      cid,
      filename: 'test.txt',
      facilitator: 'cdp'
    })
    return reference
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox()
    Model._reset()
    now = new Date('2026-12-23T12:00:00Z').getTime()
    logger = makeLogger()
    ledger = new SettlementLedger({ adapters, nowFn: () => now })
    ipfs = makeIpfs()
    runner = makeRunner()
  })

  afterEach(() => {
    sandbox.restore()
  })

  describe('#enqueue', () => {
    it('claims, marks the ledger settled with the claimTxid, and clears inFlight', async () => {
      await seedPending()

      const promise = runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: PAYMENT_TXID
      })
      assert.instanceOf(promise, Promise)
      assert.isTrue(runner.inFlight.has(REFERENCE))

      await promise

      assert.isFalse(runner.inFlight.has(REFERENCE))
      assert.isTrue(ipfs._createPinClaimWithRetry.calledOnce)
      assert.deepEqual(ipfs._createPinClaimWithRetry.firstCall.args[0], {
        cid: CID,
        filename: 'test.txt',
        paymentTxid: PAYMENT_TXID
      })

      const record = await ledger.getRecord(REFERENCE)
      assert.equal(record.status, 'settled')
      assert.equal(record.claimTxid, CLAIM_TXID)
      assert.equal(record.paymentTxid, PAYMENT_TXID)
      assert.isTrue(record.consumed)
      assert.equal(record.failurePhase, null)
    })

    it('waits the configured start delay before claiming', async () => {
      await seedPending()
      const sleepStub = sandbox.stub().resolves()
      runner = new X402ClaimRunner({
        ipfsUseCases: ipfs,
        settlementLedger: ledger,
        config: { x402: { asyncClaimStartDelayMs: 1500 } },
        nowFn: () => now,
        sleep: sleepStub,
        logger
      })

      await runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: PAYMENT_TXID
      })

      assert.isTrue(sleepStub.calledOnceWith(1500))
      assert.isTrue(ipfs._createPinClaimWithRetry.calledOnce)
    })

    it('skips claim for a start delay of 0', async () => {
      await seedPending()
      const sleepStub = sandbox.stub().resolves()
      runner = new X402ClaimRunner({
        ipfsUseCases: ipfs,
        settlementLedger: ledger,
        config: { x402: { asyncClaimStartDelayMs: 0 } },
        nowFn: () => now,
        sleep: sleepStub,
        logger
      })

      await runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: PAYMENT_TXID
      })

      assert.isFalse(sleepStub.called)
    })

    it('dedupes duplicate enqueues for the same reference into a single claim', async () => {
      await seedPending()

      const p1 = runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: PAYMENT_TXID
      })
      const p2 = runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: PAYMENT_TXID
      })

      assert.strictEqual(p1, p2)
      await p1

      assert.isTrue(ipfs._createPinClaimWithRetry.calledOnce)
      assert.isFalse(runner.inFlight.has(REFERENCE))
    })

    it('returns null and logs when there is no reference/paymentTxid/cid', () => {
      const result = runner.enqueue({})
      assert.isNull(result)
      assert.isTrue(logger.warn.calledOnce)
    })
  })

  describe('#_run retry exhaustion', () => {
    it('marks the ledger claim-failed on exhausted retries, retaining paymentTxid', async () => {
      await seedPending()
      const err = new Error('Failed to create pin claim after 3 attempt(s): boom')
      err.paymentTxid = PAYMENT_TXID
      ipfs._createPinClaimWithRetry.rejects(err)

      await runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: PAYMENT_TXID
      })

      assert.isFalse(runner.inFlight.has(REFERENCE))
      const record = await ledger.getRecord(REFERENCE)
      assert.equal(record.status, 'failed')
      assert.equal(record.failurePhase, 'claim')
      assert.isTrue(record.consumed)
      assert.equal(record.paymentTxid, PAYMENT_TXID)
      assert.include(record.lastError, 'boom')
      assert.isTrue(logger.error.called, 'expected a loud exhausted log')
      const logged = logger.error.getCalls().map(c => c.args[0]).join('\n')
      assert.include(logged, '[x402] async claim exhausted')
    })

    it('marks the ledger claim-failed when the job has no paymentTxid', async () => {
      await seedPending()

      await runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: null
      })

      assert.isFalse(ipfs._createPinClaimWithRetry.called)
      const record = await ledger.getRecord(REFERENCE)
      assert.equal(record.status, 'failed')
      assert.equal(record.failurePhase, 'claim')
      assert.isTrue(record.consumed)
    })

    it('keeps the payment consumed when the ledger claim-failed write throws', async () => {
      await seedPending()
      sandbox.stub(ledger, 'markClaimFailed').rejects(new Error('ledger down'))
      ipfs._createPinClaimWithRetry.rejects(new Error('claim failed'))

      await runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: PAYMENT_TXID
      })

      // No unhandled rejection; inFlight cleaned up.
      assert.isFalse(runner.inFlight.has(REFERENCE))
      const record = await ledger.getRecord(REFERENCE)
      assert.equal(record.status, 'claim_pending')
    })

    it('logs loud but does not throw when markSettled fails after a claim broadcast', async () => {
      await seedPending()
      sandbox.stub(ledger, 'markSettled').rejects(new Error('ledger down'))

      await runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: PAYMENT_TXID
      })

      assert.isFalse(runner.inFlight.has(REFERENCE))
      const logged = logger.error.getCalls().map(c => c.args[0]).join('\n')
      assert.include(logged, 'markSettled failed')
    })
  })

  describe('#_run adoption', () => {
    it('adopts a confirmed pin-status claim and marks the ledger settled without claiming', async () => {
      await seedPending()
      ipfs.checkAlreadyPinned.resolves({
        alreadyPinned: true,
        cid: CID,
        claimTxid: 'adopted-claim-txid'
      })

      await runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: PAYMENT_TXID
      })

      assert.isFalse(ipfs._createPinClaimWithRetry.called)
      const record = await ledger.getRecord(REFERENCE)
      assert.equal(record.status, 'settled')
      assert.equal(record.claimTxid, 'adopted-claim-txid')
      assert.equal(record.paymentTxid, PAYMENT_TXID)
      assert.isTrue(record.consumed)
    })

    it('does not adopt a claimPending result without a claimTxid (own pending state)', async () => {
      await seedPending()
      ipfs.checkAlreadyPinned.resolves({
        alreadyPinned: false,
        claimPending: true,
        cid: CID,
        paymentTxid: PAYMENT_TXID
      })

      await runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: PAYMENT_TXID
      })

      assert.isTrue(ipfs._createPinClaimWithRetry.calledOnce)
      const record = await ledger.getRecord(REFERENCE)
      assert.equal(record.status, 'settled')
      assert.equal(record.claimTxid, CLAIM_TXID)
    })

    it('falls through to claiming when the adoption check throws', async () => {
      await seedPending()
      ipfs.checkAlreadyPinned.rejects(new Error('pin-service down'))

      await runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: PAYMENT_TXID
      })

      assert.isTrue(ipfs._createPinClaimWithRetry.calledOnce)
      const record = await ledger.getRecord(REFERENCE)
      assert.equal(record.status, 'settled')
    })
  })

  describe('#_run TTL expiry', () => {
    it('marks an expired pending job claim-failed without claiming', async () => {
      await seedPending()

      await runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: PAYMENT_TXID,
        claimPendingAt: new Date(now - TTL_MS - 1000)
      })

      assert.isFalse(ipfs._createPinClaimWithRetry.called)
      const record = await ledger.getRecord(REFERENCE)
      assert.equal(record.status, 'failed')
      assert.equal(record.failurePhase, 'claim')
      assert.isTrue(record.consumed)
      assert.equal(record.paymentTxid, PAYMENT_TXID)
      assert.include(record.lastError, 'expired')
    })

    it('adopts an expired job if a claim already exists', async () => {
      await seedPending()
      ipfs.checkAlreadyPinned.resolves({ alreadyPinned: true, claimTxid: 'expired-adopt' })

      await runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: PAYMENT_TXID,
        claimPendingAt: new Date(now - TTL_MS - 1000)
      })

      assert.isFalse(ipfs._createPinClaimWithRetry.called)
      const record = await ledger.getRecord(REFERENCE)
      assert.equal(record.status, 'settled')
      assert.equal(record.claimTxid, 'expired-adopt')
    })
  })

  describe('#recoverPending', () => {
    it('resumes a fresh claim_pending record using the stored paymentTxid', async () => {
      await seedPending()

      const summary = await runner.recoverPending()
      assert.equal(summary.scanned, 1)
      assert.equal(summary.resumed, 1)
      assert.equal(summary.failed, 0)

      // Allow the detached enqueued job to finish.
      await runner.inFlight.get(REFERENCE)

      assert.isTrue(ipfs._createPinClaimWithRetry.calledOnce)
      assert.equal(ipfs._createPinClaimWithRetry.firstCall.args[0].paymentTxid, PAYMENT_TXID)
      const record = await ledger.getRecord(REFERENCE)
      assert.equal(record.status, 'settled')
      assert.equal(record.claimTxid, CLAIM_TXID)
    })

    it('is a no-op when there are no claim_pending records', async () => {
      const summary = await runner.recoverPending()
      assert.deepEqual(summary, { scanned: 0, resumed: 0, failed: 0, adopted: 0, skipped: 0 })
      assert.isFalse(ipfs._createPinClaimWithRetry.called)
    })

    it('marks a stale claim_pending record failed instead of re-claiming', async () => {
      await seedPending()
      const stale = await ledger.getRecord(REFERENCE)
      Model.records.get(REFERENCE).claimPendingAt = new Date(now - TTL_MS - 1000)
      assert.isOk(stale)

      const summary = await runner.recoverPending()
      assert.equal(summary.failed, 1)
      assert.equal(summary.resumed, 0)

      assert.isFalse(ipfs._createPinClaimWithRetry.called)
      const record = await ledger.getRecord(REFERENCE)
      assert.equal(record.status, 'failed')
      assert.equal(record.failurePhase, 'claim')
      assert.isTrue(record.consumed)
      assert.equal(record.paymentTxid, PAYMENT_TXID)
      assert.include(record.lastError, 'pending claim expired across restart')
    })

    it('adopts an existing claim for a stale record instead of failing it', async () => {
      await seedPending()
      Model.records.get(REFERENCE).claimPendingAt = new Date(now - TTL_MS - 1000)
      ipfs.checkAlreadyPinned.resolves({ alreadyPinned: true, claimTxid: 'recovered-adopt' })

      const summary = await runner.recoverPending()
      assert.equal(summary.adopted, 1)
      assert.equal(summary.failed, 0)

      assert.isFalse(ipfs._createPinClaimWithRetry.called)
      const record = await ledger.getRecord(REFERENCE)
      assert.equal(record.status, 'settled')
      assert.equal(record.claimTxid, 'recovered-adopt')
    })

    it('skips a record already in flight', async () => {
      await seedPending()

      let releaseClaim
      const claimDeferred = new Promise(resolve => { releaseClaim = resolve })
      ipfs._createPinClaimWithRetry.returns(claimDeferred)

      const p = runner.enqueue({
        cid: CID,
        filename: 'test.txt',
        reference: REFERENCE,
        paymentTxid: PAYMENT_TXID
      })
      // Let the detached job start and block on the deferred claim.
      await new Promise(resolve => setTimeout(resolve, 0))
      assert.isTrue(runner.inFlight.has(REFERENCE))

      const summary = await runner.recoverPending()
      assert.equal(summary.skipped, 1)
      assert.equal(summary.resumed, 0)

      releaseClaim({ claimTxid: CLAIM_TXID })
      await p

      assert.isTrue(ipfs._createPinClaimWithRetry.calledOnce)
      const record = await ledger.getRecord(REFERENCE)
      assert.equal(record.status, 'settled')
    })

    it('marks a claim_pending record with no paymentTxid failed', async () => {
      await ledger.reservePayment({ reference: REFERENCE, cid: CID, filename: 'test.txt' })
      await ledger.markClaimPending({
        reference: REFERENCE,
        cid: CID,
        filename: 'test.txt',
        facilitator: 'cdp'
      })

      const summary = await runner.recoverPending()
      assert.equal(summary.failed, 1)
      assert.equal(summary.resumed, 0)

      assert.isFalse(ipfs._createPinClaimWithRetry.called)
      const record = await ledger.getRecord(REFERENCE)
      assert.equal(record.status, 'failed')
      assert.equal(record.failurePhase, 'claim')
      assert.include(record.lastError, 'claim_pending record has no paymentTxid')
    })

    it('never throws when the ledger scan fails', async () => {
      sandbox.stub(ledger, 'listRecords').rejects(new Error('ledger unavailable'))

      const summary = await runner.recoverPending()
      assert.deepEqual(summary, { scanned: 0, resumed: 0, failed: 0, adopted: 0, skipped: 0 })
      assert.isTrue(logger.error.called)
    })

    it('continues recovering other records when one record write fails', async () => {
      const refA = 'runner-nonce-a'
      const refB = 'runner-nonce-b'
      await seedPending({ reference: refA })
      await seedPending({ reference: refB })

      const realMarkClaimFailed = ledger.markClaimFailed.bind(ledger)
      sandbox.stub(ledger, 'markClaimFailed').callsFake(async (args) => {
        if (args.reference === refA) throw new Error('write failed')
        return realMarkClaimFailed(args)
      })
      Model.records.get(refA).claimPendingAt = new Date(now - TTL_MS - 1000)
      Model.records.get(refB).claimPendingAt = new Date(now - TTL_MS - 1000)

      const summary = await runner.recoverPending()
      assert.equal(summary.scanned, 2)
      assert.equal(summary.failed, 2)

      const recordB = await ledger.getRecord(refB)
      assert.equal(recordB.status, 'failed')
      assert.equal(recordB.failurePhase, 'claim')
    })
  })
})
