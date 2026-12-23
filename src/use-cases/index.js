/*
  This is a top-level library that encapsulates all the additional Use Cases.
  The concept of Use Cases comes from Clean Architecture:
  https://troutsblog.com/blog/clean-architecture
*/

// Local libraries
import UserUseCases from './user.js'
import IpfsUseCases from './ipfs-use-cases.js'
import { UsageUseCases } from './usage-use-cases.js'
import { SettlementLedger } from './settlement-ledger.js'
import { X402ClaimRunner } from './x402-claim-runner.js'

class UseCases {
  constructor (localConfig = {}) {
    this.adapters = localConfig.adapters
    if (!this.adapters) {
      throw new Error(
        'Instance of adapters must be passed in when instantiating Use Cases library.'
      )
    }

    // console.log('use-cases/index.js localConfig: ', localConfig)
    this.user = new UserUseCases(localConfig)

    // Persisted x402 settlement ledger (replay protection + USDC-in/BCH-out
    // audit trail). Shared with the IPFS use-cases.
    this.settlementLedger = localConfig.settlementLedger || new SettlementLedger({
      adapters: this.adapters,
      config: localConfig.config
    })

    this.ipfs = new IpfsUseCases({ ...localConfig, settlementLedger: this.settlementLedger })

    // In-process background runner for the x402 async paid-pin-claim flow
    // (fund sync, claim async). Inert until a job is enqueued: with no
    // claim_pending ledger records, boot recovery is a no-op.
    this.x402ClaimRunner = localConfig.claimRunner || new X402ClaimRunner({
      ipfsUseCases: this.ipfs,
      settlementLedger: this.settlementLedger,
      config: localConfig.config
    })
    this.ipfs.claimRunner = this.x402ClaimRunner

    this.usage = new UsageUseCases(localConfig)
  }

  // Run any startup Use Cases at the start of the app.
  async start () {
    // Load the usage stats from the database
    await this.usage.loadUsage()

    // Lazily prune expired x402 settlement ledger records (never throws).
    await this.settlementLedger.pruneIfDue()

    // Resume or fail claim_pending ledger records left over from a previous
    // process (crash/restart recovery). Never blocks startup on error.
    try {
      await this.x402ClaimRunner.recoverPending()
    } catch (err) {
      console.error('[x402] claim runner boot recovery failed: ', err.message || err)
    }

    console.log('Async Use Cases have been started.')

    return true
  }
}

export default UseCases
