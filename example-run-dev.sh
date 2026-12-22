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
# ceil(bytes/1MB), converted to USDC at the spot oracle rate with a buffer,
# floored at X402_MIN_CHARGE_USDC.
#export X402_ENABLED=true
# Network in CAIP-2 format: 'eip155:8453' (Base mainnet) or 'eip155:84532' (Base Sepolia)
#export X402_NETWORK=eip155:8453
# Dedicated USDC collection address (payTo) on Base
#export X402_USDC_PAYTO_ADDRESS=YOUR_USDC_PAYTO_ADDRESS_HERE
# BCH/USD spot-rate oracle + buffer + minimum charge (USDC)
#export X402_SPOT_RATE_URL=https://api.coinbase.com/v2/prices/BCH-USD/spot
#export X402_SPOT_BUFFER=1.1
#export X402_MIN_CHARGE_USDC=0.01
# Facilitators: PRIMARY_FACILITATOR (cdp|dexter|payai) + ACTIVE_FACILITATORS (CSV)
#export PRIMARY_FACILITATOR=cdp
#export ACTIVE_FACILITATORS=cdp,dexter,payai
# Coinbase CDP API keys (only needed when the CDP facilitator is active).
# NEVER commit real key values.
#export FACILITATOR_KEY_ID=YOUR_CDP_KEY_ID_HERE
#export FACILITATOR_SECRET_KEY=YOUR_CDP_SECRET_KEY_HERE

npm start
