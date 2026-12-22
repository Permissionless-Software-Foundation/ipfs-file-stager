#!/bin/bash

# Customize this script with the following environment variables:

# Debug level. 0 = minimal info. 2 = max info.
# This value set by docker-compose.yml
export DEBUG_LEVEL=0

# Configure REST API port
export PORT=5040

# Allow users to pay for pins with BCH.
#export ENABLE_BCH_PAYMENTS=true

# Base URL of the pin-service. It serves the BCH payout address and the
# sats/MB rate (GET /ipfs/payment-address), and validates the payment before
# pinning the file. Required when ENABLE_BCH_PAYMENTS is set.
#export PIN_SERVICE_URL=http://localhost:5031

# x402 (USDC on Base) payments. Disabled by default.
# The 402 price is dynamic: council sats/MB (from the pin-service) x
# ceil(bytes/1MB), converted to USDC at the spot rate (price-API conversion) with a buffer,
# floored at X402_MIN_CHARGE_USDC.
#export X402_ENABLED=true
# Network in CAIP-2 format: 'eip155:8453' (Base mainnet) or 'eip155:84532' (Base Sepolia)
#export X402_NETWORK=eip155:8453
# Dedicated USDC collection address (payTo) on Base
#export X402_USDC_PAYTO_ADDRESS=YOUR_USDC_PAYTO_ADDRESS_HERE
# BCH/USD price-API conversion + buffer + minimum charge (USDC). Default is
# https://bch.fullstack.cash/v6/price/bchusd; repointable to any endpoint
# returning a parseable JSON rate (CoinGecko, Coinbase, etc.).
#export X402_SPOT_RATE_URL=https://bch.fullstack.cash/v6/price/bchusd
#export X402_SPOT_BUFFER=1.1
#export X402_MIN_CHARGE_USDC=0.01
# Facilitators: PRIMARY_FACILITATOR (cdp|dexter|payai) + ACTIVE_FACILITATORS (CSV)
#export PRIMARY_FACILITATOR=cdp
#export ACTIVE_FACILITATORS=cdp,dexter,payai
# Coinbase CDP API keys (only needed when the CDP facilitator is active).
# NEVER commit real key values.
#export FACILITATOR_KEY_ID=YOUR_CDP_KEY_ID_HERE
#export FACILITATOR_SECRET_KEY=YOUR_CDP_SECRET_KEY_HERE
# Facilitator hardening: hard per-call timeouts, /supported capability cache,
# and exponential cooldown for a failing facilitator (base x 2^n, capped).
#export X402_VERIFY_TIMEOUT_MS=10000
#export X402_SETTLE_TIMEOUT_MS=20000
#export X402_SUPPORTED_TIMEOUT_MS=10000
#export X402_FACILITATOR_COOLDOWN_BASE_MS=30000
#export X402_FACILITATOR_COOLDOWN_MAX_MS=600000
#export X402_SUPPORTED_CACHE_TTL_MS=300000
# Persisted x402 settlement ledger (MongoDB collection x402settlements):
# replay protection on the payment nonce/reference + USDC-in/BCH-out audit trail.
# Records older than this many days are lazily pruned at startup.
#export X402_LEDGER_RETENTION_DAYS=90
#export X402_LEDGER_PRUNE_INTERVAL_MS=86400000
# Retry the pin claim (never the broadcast) while the freshly broadcast BCH
# funding tx propagates. Defaults: 3 attempts with 5s then 15s backoff.
#export X402_CLAIM_RETRY_ATTEMPTS=3
#export X402_CLAIM_RETRY_BASE_DELAY_MS=5000
#export X402_CLAIM_RETRY_MULTIPLIER=3
#export X402_CLAIM_RETRY_MAX_DELAY_MS=60000
# Optional explicit backoff CSV (overrides base/multiplier), e.g. 5000,15000,45000
#export X402_CLAIM_RETRY_DELAYS_MS=
# Miner fee rate (sat/B) for the BCH transaction that funds each pin claim
# (minimal-slp-wallet constructor `fee` option; library default is 1.2 sat/B).
#export X402_CLAIM_FEE_RATE=2
# Ordered CSV of consumer-api base URLs used as the PRIMARY UTXO source when
# funding a pin claim. bch.fullstack.cash (fulcrum, the last resort) is rate
# limited, so the consumer-api is preferred.
#export X402_UTXO_CONSUMER_URLS=https://free-bch.fullstack.cash/,https://cashstack.tokentiger.com/
# Last-resort fulcrum (bch-api) base URL for the funding UTXO fetch.
#export X402_BCH_API_URL=https://bch.fullstack.cash/v6

npm start
