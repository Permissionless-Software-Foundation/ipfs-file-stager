# psffpp-x402-mcp

An MCP server that pins files to [PSFFPP](https://psffpp.com) through an x402 file-hosting
endpoint, paying per call in **USDC on Base**, and returns the on-chain receipt.

```
pin_file    upload → 402 quote → pay → 202 claimPending → poll claim-status
pin_status  claim state, whether the data is pinned, retrieval URL
```

Two tools, deliberately. Everything else a caller might want (listing pins, renewing,
replicating) is a service feature, not a tool.

## ⚠️ Read this first

**Uploading publishes the file before any payment.** The moment `pin_file` returns a CID,
the bytes are retrievable (`GET /ipfs/download/<cid>` on the consumer instance, and any IPFS gateway). Payment buys
**pinning** — durable replication plus an on-chain claim — not confidentiality. Uploads are
also **irreversible**: content-addressed and cached by gateways, so deleting your copy does
not unpublish it. Never pin secrets, keys or private documents.

The `filename` argument is written into the pin claim and is **permanently public on
Bitcoin Cash**. Use a neutral label or a content hash, never an internal path or a client
name.

## Install

```bash
npx psffpp-x402-mcp          # once published
# or from a checkout of this repo:
node mcp/src/server.mjs
```

Requirements: Node 20+, a Base wallet holding enough USDC for the call (a pin is one
cent and up at today's prices — quote is authoritative).

## Configure

| variable | meaning |
|---|---|
| `X402_KEY_FILE` | path to a 0600 file holding the EVM private key (default `~/.config/psffpp-x402/key`) |
| `X402_PRIVATE_KEY` | alternative to the file; prefer the file so the key never lands in a process list |
| `X402_MAX_ATOMIC` | hard cap per call in USDC atomic units (default `20000` = $0.02). `pin_file` refuses to pay above it |
| `PSFFPP_X402_BASE_URL` | endpoint base, default `https://file-hosting.cashstack.nl` |
| `PSFFPP_RETRIEVAL_BASE_URL` | consumer instance used for `retrieval_url` (`GET <base>/ipfs/download/<cid>`); default `https://free-bch.fullstack.cash` |
| `PSFFPP_UPLOAD_TIMEOUT_MS` | request deadline for `POST /ipfs/upload` (default `60000`) |
| `PSFFPP_QUOTE_TIMEOUT_MS` | request deadline for the unpaid 402 quote (default `30000`) |
| `PSFFPP_PAY_TIMEOUT_MS` | request deadline for the paid POST (default `120000` — cold paid calls run ~1 min) |
| `PSFFPP_CLAIM_STATUS_TIMEOUT_MS` | request deadline for each claim-status lookup (default `15000`) |
| `PSFFPP_PIN_STATUS_TIMEOUT_MS` | request deadline for the pin-status lookup (default `15000`) |
| `PSFFPP_CLAIM_MAX_CONSECUTIVE_ERRORS` | consecutive claim-status lookup errors tolerated while polling before reporting `claim_status: "unknown"` (default `3`) |
| `X402_NETWORK` | default `eip155:8453` (Base mainnet) |
| `PSFFPP_PIN_SERVICE_URL` | base for `GET <base>/ipfs/pin-status/<cid>` (the availability half of `pin_status`); default = `PSFFPP_RETRIEVAL_BASE_URL` (`https://free-bch.fullstack.cash`) |

The server never prints the key. It pays with the same `@x402/core` client the reference
client in `../examples/x402-pin-client.mjs` uses, and it will not exceed the cap for any
reason — a tool that can silently spend is a different risk class.

Every request has an explicit deadline (Node's `fetch` defaults to 300 s, which would let a
wedged upstream stall a tool call for minutes). An upload or quote timeout throws before any
payment — safe to retry. A **paid POST** timeout is different: the tool returns
`payment_state: "unknown"` with the CID and tells the caller to check `pin_status` before
retrying (never pin again blindly).

## Wire it into a client

```json
{
  "mcpServers": {
    "psffpp": {
      "command": "npx",
      "args": ["psffpp-x402-mcp"],
      "env": { "X402_KEY_FILE": "/home/you/.config/x402/base.key", "X402_MAX_ATOMIC": "20000" }
    }
  }
}
```

## Tool parameters

Tool schema parameters are **snake_case by MCP convention** (`content_base64`, `max_atomic`) —
the names are part of the public schema, so keep them as they are. The `eslint-disable camelcase`
at the top of `src/server.mjs` exists for that reason and must not be "fixed" by a lint pass.

## What `pin_file` returns

```json
{
  "cid": "bafkreicthel4vsgxgw4ofjjpc2fdske5rqszzbqaghssxg73kfzi7lcpgi",
  "filename": "mcp-smoke.txt",
  "bytes": 74,
  "paid_atomic": "10000",
  "paid_usdc": "0.010000",
  "settlement": { "network": "eip155:8453", "payer": "0xCaC9…9Aaf3", "success": true,
                  "transaction": "0xef51ef826c2a50c072f81dafabf732b3eea0057e1997451730cbd220d2db6975" },
  "claim_pending": true,
  "payment_txid": "41ff6bd65a6a120bc924804e4fe29a8523168acc3f8818ed9b85786bc178adfd",
  "claim_txid": null,
  "claim_status": "pending",
  "claim_pending_reason": "claim broadcast, not yet mined (BCH blocks average ~10 minutes; a 30–40 minute gap happens) — this tool polls for about 3 minutes (PSFFPP_POLL_TRIES × PSFFPP_POLL_MS) and then returns the last state it saw; call pin_status to keep checking",
  "retrieval_url": "https://free-bch.fullstack.cash/ipfs/download/bafkreic…",
  "verify": "claim OP_RETURN = <marker 0x00510000> <paymentTxid> <CID> <filename>; it spends the pool payment output",
  "note": "a receipt proves the claim and its term, not that the bytes are retrievable now — fetch and hash to check"
}
```

That is a real response from the smoke test on 2026-12-23, not a mock: `pin_status` for the
same CID reports the claim broadcast while it is still unconfirmed, which is the honest
state — see `../skill.md`, which is the source of truth for every field and every failure
mode (the 409 unstaged case, the post-payment recovery path, the one-year term).

## Two stages: claim, then download

`claim-status: settled` only means the **claim transaction is on-chain**. The pin service
then **downloads the bytes** in a second stage. The clean path is typically a few minutes
(2026-12-23, 39 B: `dataPinned: true` ~4 min after upload, `downloadTries: 0`); if the first
download fails, add a ~10-minute backoff (the same day another 39 B pin took 18 minutes from
`settled` to `dataPinned`, `downloadTries: 1`). `pin_status` surfaces that second stage in
`availability`:

```json
"availability": { "data_pinned": false, "valid_claim": true, "download_tries": 1,
                  "file_size": null, "last_download_attempt": "2026-12-23T20:54:19.000Z",
                  "next_retry_at": "2026-12-23T21:04:19.000Z", "sats_paid": 600,
                  "epoch_sats_per_mb": 5700, "payment_kind": "bch-pool" }
```

So `claim: settled` + `data_pinned: false` means *claim done, download queued, retry at
`next_retry_at`* — not a pin yet.

Two null meanings, don't misread them: **`valid_claim: null` is "not evaluated yet"** (our
own record still had `validClaim: null` after `dataPinned: true`; only `false` means the
claim was rejected), and **`availability: null` is "the pin-service lookup failed"** — the
raw `pin` field carries the error, retry; it says nothing about the pin or the CID. `pin_file` also resolves the wallet before uploading:
upload publishes the bytes irreversibly, so a missing key now fails with
`no wallet key at <path> … nothing was uploaded or paid` instead of publishing first.

## Three checks, don't collapse them

- **Claim for term** — the claim transaction, verifiable on a BCH explorer, permanent.
- **Fetch for availability** — `GET /ipfs/download/<cid>` on the consumer instance (`PSFFPP_RETRIEVAL_BASE_URL`) or any IPFS gateway returns the bytes, or it doesn't.
- **sha256 for integrity** — hash what you fetched against what you uploaded.

A receipt is not proof of availability, and a fetch is not proof of a pin — and a hang is
not proof of absence: the staging node can serve the bytes before a pin exists, and the
same endpoint can hang (0 bytes) after a claim has settled. Only `data_pinned: true` in the
pin record proves the pin; a fetch proves retrievability from that endpoint, not durability.

## Tests

```bash
npm run smoke                      # read-only: claim state for a known CID
node test/smoke.mjs pin            # live: uploads ~70 bytes and pays the quote (costs ~$0.01)
```

`npm run smoke` defaults to an x402-settled CID, so a healthy run prints a receipt and spends
nothing; pass a CID to check any other pin. A 404 prints a note instead of raw JSON: the CID may
belong to a pin made through the BCH rail, which the x402 ledger does not track (see `skill.md`).

The smoke test spends real money when you run the `pin` mode. That is intentional — a
mock of a payment flow proves nothing — but be aware of it in CI.

## Releases

Published to npm by the repo's Jenkins semantic-release pipeline — the root `package.json`
`release` config runs `@semantic-release/npm` twice: once for the stager (`npmPublish: false`)
and once with `pkgRoot: "mcp"` (`npmPublish: true`) to bump and publish this package. There is
nothing to run locally: a `feat`/`fix` commit merged to `master` releases a new version.

The version number tracks the **stager's release, not this package's maturity** — the first
publish is 1.22.0 because the stager is at 1.22.0, not because the MCP server has had breaking
changes. Read `skill.md` for what the service can do. Every stager release also bumps `mcp`
even when `mcp/` did not change, so the npm version list is not a history of this package.

`mcp/package-lock.json`'s version field is not bumped by the release (only `package.json` is);
that is cosmetic and `npm ci` still works. Do not "fix" it with an `npm install` mid-release.

## License

MIT, same as the stager it ships beside.
