/*
  Persisted x402 settlement ledger model.

  One document per x402 payment reference (the EIP-3009 authorization nonce, or
  a deterministic fallback hash). The unique index on `reference` is the replay
  protection: a repeated payment payload can not be recorded twice.

  Status lifecycle:
    verify  -> payment validated and reserved; BCH claim in progress
    claim_pending -> BCH funding tx broadcast; USDC settles at 202 and the
               background pin claim is still pending (payment consumed)
    settled -> pin claim created; payment consumed (audit trail links the USDC
               payment reference to the BCH funding txid and claim txid)
    failed  -> attempt failed. `failurePhase: 'fund'` (or legacy null) means the
               failure happened before consumption and the same reference may be
               retried; `failurePhase: 'claim'` means USDC already settled and
               the payment stays consumed (never re-charged)
*/

// Global npm libraries
import mongoose from 'mongoose'

const X402Settlement = new mongoose.Schema({
  reference: { type: String, required: true, unique: true, index: true },
  nonce: { type: String, default: null },
  status: {
    type: String,
    enum: ['verify', 'claim_pending', 'settled', 'failed'],
    default: 'verify',
    index: true
  },
  consumed: { type: Boolean, default: false, index: true },

  amountAtomic: { type: String, default: null },
  amountUsdc: { type: Number, default: null },
  payTo: { type: String, default: null },
  payer: { type: String, default: null },
  network: { type: String, default: null },
  scheme: { type: String, default: null },

  // Routing / audit context.
  facilitator: { type: String, default: null },
  cid: { type: String, default: null },
  filename: { type: String, default: null },

  // BCH side of the USDC-in -> BCH-out link (W1 design note §4).
  paymentTxid: { type: String, default: null },
  claimTxid: { type: String, default: null },

  attempts: { type: Number, default: 1 },
  lastError: { type: String, default: null },
  failurePhase: { type: String, enum: ['fund', 'claim', null], default: null },

  events: [{
    status: String,
    timestamp: Date,
    facilitator: String,
    error: String,
    paymentTxid: String,
    claimTxid: String,
    retry: Boolean
  }],

  verifiedAt: { type: Date, default: null },
  claimPendingAt: { type: Date, default: null },
  settledAt: { type: Date, default: null },
  failedAt: { type: Date, default: null },
  consumedAt: { type: Date, default: null }
}, { timestamps: true })

X402Settlement.index({ cid: 1, status: 1 })

export default mongoose.model('x402Settlement', X402Settlement)
