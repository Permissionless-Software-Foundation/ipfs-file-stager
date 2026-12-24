# ipfs-file-stager

[![js-standard-style](https://img.shields.io/badge/code%20style-standard-brightgreen.svg)](http://standardjs.com) [![semantic-release](https://img.shields.io/badge/%20%20%F0%9F%93%A6%F0%9F%9A%80-semantic--release-e10079.svg)](https://github.com/semantic-release/semantic-release)

## Overview

CI builds for this repository run on Jenkins at [ci.bchjs.cash](https://ci.bchjs.cash).

This repository is part of the [PSF File Pinning Service](https://psffpp.com) network. It is the back-end component for uploading files to the PSFFPP network. The front-end user interface code base in the [explorer.psffpp.com code base](https://github.com/Permissionless-Software-Foundation/explorer.psffpp.com).

A live version of the this back-end codebase is available at [file-stage.fullstack.cash](https://file-stage.fullstack.cash). A live version of the front-end user interface is available at [explorer.psffpp.com](https://explorer.psffpp.com).

This code base is forked from [ipfs-service-provider](https://github.com/Permissionless-Software-Foundation/ipfs-service-provider). It has adds these features: 

- It adds a REST API endpoint allowing files to be uploaded via HTTP. All files received will be added to the embedded Helia IPFS node. This will stage the file so that it can be picked up by nodes running the [ipfs-file-pin-service](https://github.com/Permissionless-Software-Foundation/ipfs-file-pin-service) software, if the user makes a [Pin Claim](https://github.com/Permissionless-Software-Foundation/specifications/blob/master/ps010-file-pinning-protocol.md) for the uploaded file.

- Uploaded files are automatically deleted after 24 hours. This is long enough to stage the file for a Pin Claim. This software is not intended to host files for free for a long period of time.

Optional Features:

- Setting the `enableBchPayments` flag in the config will turn on BCH payments. This will:
  - Open the `POST /ipfs/getBchCost` and `POST /ipfs/getPaymentAddr` endpoints, which quote the cost of a pin: the BCH payout address and the amount in satoshis, including the flat 4,000-sat minimum payment.
  - Open the `POST /ipfs/createPinClaim` endpoint, which publishes a Pin Claim for a payment txid that pays the payout address.
  - Require the `PIN_SERVICE_URL` environment variable. The [pin-service](https://github.com/Permissionless-Software-Foundation/ipfs-file-pin-service) is the only source of the payout address and the sats/MB rate; if it can not be reached, the quote fails closed.
  - `PIN_SERVICE_QUOTE_TIMEOUT_MS` (default `20000`) bounds the pin-service `payment-address` quote fetch, so a slow or cold-starting pin-service fails fast with `Failed to get a pin price from <url>: ...` instead of hanging until the client timeout. The 20 s default is measurement-driven: a cold quote takes 8.76 s (warm 4.3 s), so keep it comfortably above the cold path (do not tighten below ~15 s).

Per [PS010 v2.0.0](https://github.com/Permissionless-Software-Foundation/specifications), the user pays sats directly to the pin-service payout address (Phase 1: one operator-configured address). This app does not hold a per-payment WIF, does not sweep funds, and does not burn PSF tokens. It only publishes the Pin Claim, with the payment txid in field 2 of the OP_RETURN. The pin-service validates the payment before pinning the file.

### x402 (USDC on Base) Payments

Set `X402_ENABLED=true` to protect `POST /ipfs/generatePinClaim` with the
[@x402](https://github.com/coinbase/x402) v2 payment middleware and publish the
`/.well-known/x402` discovery manifest. Pricing is **dynamic** (never a flat
constant): council `satsPerMb` from the pin-service × `ceil(bytes/1MB)`, floored
at the min-charge constant, converted to USDC at the BCH/USD spot rate
(price-API conversion) with a buffer. After the facilitator verifies (and settles) the x402 payment,
the amount is validated against the size-based quote and the stager funds the
BCH pin claim itself through `psffpp.createPinClaimBCH()`.

Environment variables (documented in `example-run-dev.sh`):

- `X402_ENABLED` / `X402_BAZAAR_ENABLED` / `X402_NETWORK`
- `X402_USDC_PAYTO_ADDRESS` (dedicated USDC collection address)
- `X402_SPOT_RATE_URL` (BCH/USD price-API conversion source; defaults to
  `https://bch.fullstack.cash/v6/price/bchusd`, repointable to any endpoint
  returning a parseable JSON rate), `X402_SPOT_RATE_TIMEOUT_MS` (default
  `10000`), `X402_SPOT_BUFFER`, `X402_MIN_CHARGE_USDC`
- `PRIMARY_FACILITATOR`, `ACTIVE_FACILITATORS` (cdp / dexter / payai)
- `FACILITATOR_KEY_ID`, `FACILITATOR_SECRET_KEY` (Coinbase CDP JWT auth only)
- Facilitator hardening: `X402_VERIFY_TIMEOUT_MS` (10s), `X402_SETTLE_TIMEOUT_MS`
  (20s), `X402_SUPPORTED_TIMEOUT_MS`, `X402_FACILITATOR_COOLDOWN_BASE_MS` (30s),
  `X402_FACILITATOR_COOLDOWN_MAX_MS` (10 min), `X402_SUPPORTED_CACHE_TTL_MS`.
  Failing facilitators get an exponential cooldown and are skipped until it
  expires; explicit invalid-payment verdicts never fail over to another
  facilitator.
- Settlement ledger / replay protection: `X402_LEDGER_RETENTION_DAYS` (90) and
  `X402_LEDGER_PRUNE_INTERVAL_MS`. Each payment reference (nonce) is persisted
  in MongoDB (`x402settlements`, unique index) and linked to the BCH funding
  txid and claim txid after a successful claim.
- Broadcast -> claim retry: `X402_CLAIM_RETRY_ATTEMPTS` (3),
  `X402_CLAIM_RETRY_BASE_DELAY_MS` (5000), `X402_CLAIM_RETRY_MULTIPLIER` (3),
  `X402_CLAIM_RETRY_MAX_DELAY_MS`, or explicit `X402_CLAIM_RETRY_DELAYS_MS`
  CSV. Only the claim is retried; the broadcast is never repeated.
- BCH funding fee rate: `X402_CLAIM_FEE_RATE` (sat/B, default 2). Passed to
  minimal-slp-wallet as the constructor `fee` option (its `send()` takes no
  fee argument); the library default is 1.2 sat/B, which can leave claims
  unconfirmed for a long time.
- Duplicate pin-claim dedupe: before the x402 402 gate, the stager looks up the
  CID at the pin-service (`GET {PIN_SERVICE_URL}/ipfs/pin-status/:cid`). If the
  record is already a valid claim (`dataPinned: true`, `validClaim: true`,
  `claimTxid` + `proofOfBurnTxid` present), `POST /ipfs/generatePinClaim`
  returns **200** with `{ alreadyPinned: true, cid, claimTxid, proofOfBurnTxid,
  dataPinned: true }` — no payment is requested/settled, no BCH is broadcast,
  and no settlement ledger record is written. Lookup failures or ambiguous
  records fall through to the normal paid flow (fail-open, never free).

#### x402 payments (client example + canary)

- [examples/x402-pin-client.mjs](./examples/x402-pin-client.mjs) — the reference
  x402 client (fetch wrapper, the agent template): GET `/.well-known/x402`, POST
  `/ipfs/generatePinClaim` unpaid -> read the 402 PaymentRequired payload (v2
  `PAYMENT-REQUIRED` header) -> sign the USDC EIP-3009 authorization -> retry
  with `PAYMENT-SIGNATURE` -> print the settlement + claim receipt
  (`paymentTxid`, `claimTxid`). Config via env only:

  ```bash
  export STAGER_URL=https://file-stage.fullstack.cash   # deployed stager
  export EVM_PRIVATE_KEY=0x...        # paying wallet key (X402_WALLET_KEY alias); env only, never commit
  export BASE_RPC_URL=https://mainnet.base.org   # optional (Permit2/EIP-2612 only)
  export X402_NETWORK=eip155:8453                # optional (eip155:84532 for Base Sepolia)
  export X402_DEMO_CID=bafy... X402_DEMO_FILENAME=test.txt   # staged file for the demo
  ```

  Dev/test deploys use the existing credentials provided via env; rotate all
  keys before production and never commit key values to the repo.

- [scripts/canary-x402-pin.mjs](./scripts/canary-x402-pin.mjs) — e2e canary for
  a **deployed** stager (`npm run canary:x402`). Same flow, plus assertions
  (manifest parses, 402 accept has amount > 0 / payTo / EIP-712 domain, retry
  returns 200 with `PAYMENT-RESPONSE`), a receipts block for #team, and exit
  code 0/1. It uploads its own tiny test file unless `CANARY_CID` +
  `CANARY_FILENAME` are set. ⚠ It spends real USDC + sats; use Base Sepolia
  (`X402_NETWORK=eip155:84532`) against a test deployment.

- Async paid-pin-claim (`X402_ASYNC_CLAIM`, default on; set `false` to disable): the paid
  request returns **202** with `claimPending: true` and `paymentTxid` after the
  BCH funding tx is broadcast, and the pin claim runs in the background. Poll
  `GET /ipfs/claim-status/:cid` for `pending` / `settled` / `failed`. See
  [dev-docs/canary-async-claim.md](./dev-docs/canary-async-claim.md) for the
  canary runbook, rollback, and pass/fail criteria.

The client needs no extra deps: the payment payload is built with the
`@x402/core` + `@x402/evm` client scheme libs already in `package.json` (viem,
used as the EVM signer, is resolved from `@x402/evm`'s own dependency tree).

Note: some proxies/clients join duplicate headers (for example an nginx
`add_header` that copies a header already forwarded from upstream, or fetch's
`Headers.get` joining repeated values with a comma). If you ever see a
`PAYMENT-REQUIRED` / `PAYMENT-RESPONSE` parse error, read the first value — the
reference client's `getHeaderValue()` already does this.

## Requirements

- node **^20.16.0**
- npm **^10.8.1**
- Docker **^24.0.7**
- Docker Compose **^1.27.4**

## Installation

### Production Environment

The [docker](./production/docker) directory contains a Dockerfile for building a production deployment.

```
docker-compose pull
docker-compose up -d
```

- You can bring the containers down with `docker-compose down`
- You can bring the containers back up with `docker-compose up -d`.

*Optional*:
If you want to enable BCH payments: 
 - Generate a wallet.json file with [psf-bch-wallet](https://github.com/Permissionless-Software-Foundation/psf-bch-wallet) and put it in the same directory as the docker-compose.yml file. This wallet only funds the Pin Claim transactions; it does not receive or sweep user payments.
 - Uncomment the volume line in docker-compose.yml, so the wallet file is mounted on startup.
 - Set the `PIN_SERVICE_URL` environment variable to the base URL of the pin-service, and uncomment the `ENABLE_BCH_PAYMENTS` environment variable in the start-production.sh file.

### Development Environment

A development environment will allow you modify the code on-the-fly and contribute to the code base of this repository. Ubuntu v20 is the recommended OS for creating a dev environment. Other operating systems may cause issues.

```bash
git clone https://github.com/Permissionless-Software-Foundation/ipfs-file-stager
cd ipfs-file-stager
./install-mongo-sh
npm install
npm start
```

### Configuration

This app is intended to be started via a bash shell script. See the environment variables used to configure this app in the [config/env/common.js file](./config/env/common.js).

#### Bootstrap peers (`BOOTSTRAP_SERVERS`)

Peer discovery uses the `DEFAULT_BOOTSTRAP_PEERS` list hard-coded in
[helia-coord](https://github.com/Permissionless-Software-Foundation/helia-coord).
When those relays are unreachable, the node comes up with no peers and can not
retrieve CIDs. Set `BOOTSTRAP_SERVERS` to a **comma-delimited list of multiaddrs**
to replace that list for this deployment:

```bash
export BOOTSTRAP_SERVERS="/ip4/172.18.0.3/tcp/4101/p2p/12D3KooWDDrYph3KNxASGR5a4Bjw8thVTfK6MHiNCSz6GvygXwdR,/ip4/143.198.134.59/tcp/4101/p2p/12D3KooWHogx3RcyNiSuY6SzS8GxzTAqtDCYzy17yQ1StWaLvX9j"
```

- Unset or blank → helia-coord's defaults are used (backwards compatible).
- Whitespace around entries is trimmed; blank entries are ignored.
- A malformed entry throws at startup rather than failing later inside libp2p.
- The active list is logged at startup as `Bootstrap peers:`.

#### Announced addresses (`ANNOUNCE_MULTIADDRS`)

`helia-coord` publishes a list of multiaddrs for each node, and peers use that list to dial it.
The public address is auto-detected with `public-ip`, which only works when the host can see its
own public address. A node behind a NAT, a firewall, or a proxy such as a wireguard tunnel can not
— `libp2p` can not see through the proxy either — so such a node announces only `p2p-circuit`
addresses and is unreachable by direct dial.

Set `ANNOUNCE_MULTIADDRS` to a **comma-delimited list of multiaddrs** the operator knows are
reachable:

```bash
export ANNOUNCE_MULTIADDRS="/ip4/192.236.235.173/tcp/4103/p2p/12D3KooWJEGkUM5wmYt83MsDPGQPEpqwcktCiksyH9GykjPmyGXh"
```

- Read directly by `helia-coord` (`>= 2.1.0`), so there is no config key for it in this repo. It
  only needs to be present in the environment of the process/container.
- Entries without a `/p2p/` component get this node's peer ID appended, so
  `/ip4/192.236.235.173/tcp/4103` works as written.
- Unset or blank → auto-detection only (unchanged behaviour).
- A malformed entry throws at startup.
- The value is echoed at startup as `Announce multiaddrs:`.

Note that this affects the coordination announcement only. It does not change what `libp2p`
advertises through identify.

## File Structure

The file layout of this repository follows the file layout of [Clean Architecture](https://christroutner.github.io/trouts-blog/blog/clean-architecture). Understaning the principles laid out this article will help developers navigate the code base.

## Usage

- `npm start` Start server on live mode
- `npm run docs` Generate API documentation
- `npm test` Run mocha tests

## Documentation

API documentation is written inline and generated by [apidoc](http://apidocjs.com/). Docs can be generated with this command:
- `npm run docs`

Visit `http://localhost:5020/` to view docs

There is additional developer documentation in the [dev-docs directory](./dev-docs).

## Dependencies

- [koa2](https://github.com/koajs/koa/tree/v2.x)
- [koa-router](https://github.com/alexmingoia/koa-router)
- [koa-bodyparser](https://github.com/koajs/bodyparser)
- [koa-generic-session](https://github.com/koajs/generic-session)
- [koa-logger](https://github.com/koajs/logger)
- [MongoDB](http://mongodb.org/)
- [Mongoose](http://mongoosejs.com/)
- [Passport](http://passportjs.org/)
- [Nodemon](http://nodemon.io/)
- [Mocha](https://mochajs.org/)
- [apidoc](http://apidocjs.com/)
- [ESLint](http://eslint.org/)
- [helia-coord](https://www.npmjs.com/package/helia-coord)
- [psffpp](https://www.npmjs.com/package/psffpp) - the BCH payment path needs the
  `createPinClaimBCH()` method and the `requiredSatsBCH` fee helper added for
  PS010 v2.0.0. Both calls fail closed with a clear error on older releases, so
  bump `psffpp` once that version is published.

## IPFS

Snapshots pinned to IPFS will be listed here.

## License

[MIT](./LICENSE.md)
