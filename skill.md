# Skill: Pin a file to PSFFPP via x402 (USDC on Base)

Pin a file to the PSF File Pinning Protocol network with a single x402-paid HTTP flow.
No account, no API key: your agent needs only a Base wallet with USDC. Every payment
returns a receipt whose validity can be verified on-chain, forever, without asking us.

## Endpoint

- **Base URL:** `https://file-hosting.cashstack.nl`
- **x402 manifest:** `GET /.well-known/x402` (x402 v2; read this first — it carries the
  current pricing terms and `payTo` address)
- **Paid route:** `POST /ipfs/generatePinClaim` (JSON: `{ "cid": "...", "filename": "..." }`)
- **Free route:** `POST /ipfs/upload` (multipart, field `file`) → `{ "success": true, "cid": "..." }`
- **Receipt status:** `GET /ipfs/claim-status/<cid>` → `{ status: "pending"|"settled"|"failed", paymentTxid, claimTxid? }`
- **Network:** `eip155:8453` (Base mainnet), asset = native USDC
  (`0x833589fCD6eDb6E08f4c7C32D4f71B54bdA02913`), scheme `exact`
- **Max file size:** 100 MB
- **Quote validity (`maxTimeoutSeconds`):** 600 s

## ⚠️ Read this first: uploading publishes the file

**`POST /ipfs/upload` publishes the bytes BEFORE any payment.** The moment upload
returns a CID, the file is retrievable (`GET /ipfs/download/<cid>`, plus any IPFS
gateway). Payment buys **pinning** (durable replication + on-chain claim), not
confidentiality. Never upload secrets, keys, or private documents. There is no
private-storage option on this endpoint.

## What this cannot give you

- **Confidentiality** — uploads are public the instant they return a CID.
- **Private pinning** — there is no private/encrypted storage tier.
- **Permanent/forever promise** — a pin claim is stored for **at least one year**
  (per protocol); renew to extend. The claim transaction is verifiable on-chain forever,
  but the *storage* commitment runs one year at a time.
- **Large files** — 100 MB hard cap per upload.
- **Instant claim on cold starts** — the first pin claim of a new instance can take
  minutes while the IPFS/PSFFPP network warms up; the payment and claim-status still work.

## Pricing

Dynamic, council-set, priced per megabyte of staged bytes plus a dust floor:

- `sats = max(satsPerMb × ceil(bytes / 1MB), 546)` — 546 sats is the BCH dust floor;
  files below ~2 MB are priced by the floor, not by the per-MB rate.
- USD price = sats × BCH/USD × 1.1 buffer, **minimum 0.01 USDC** (10,000 atomic units).
- The authoritative amount for any request is the `amount` in the 402's
  `accepts[0]` — always read it from there, never precompute.
- Typical: a small document ≈ 600 sats ≈ **$0.01**; ~10 MB ≈ $0.13 at the current epoch.

**The empty-body probe returns the floor quote, not a per-file quote.**
`POST /ipfs/generatePinClaim` with `{}` has no CID/size to price, so it answers 402 with
the **minimum charge** (observed: `amount: "11421"` = 0.011421 USDC at 2026-12-23
rates). That number is the floor — a real file can quote higher (e.g. a 50-byte file
quoted `11267` the same day). Always read the 402 for *your* request.

## The flow

1. **Stage the file** — `POST /ipfs/upload` (multipart `file`) → `{ cid }`.
   (Reminder: this publishes the bytes; see the warning above.)
2. **Ask for the pin claim without paying** — `POST /ipfs/generatePinClaim` with JSON
   `{ cid, filename }` → **HTTP 402**. The payment terms are base64 JSON in the
   **`PAYMENT-REQUIRED` response header** (the body is an error object). Decode
   `accepts[0]` and build the EIP-3009 `transferWithAuthorization` payment:
   the EIP-712 domain comes from `accepts[0].extra` (`name`, `version` — currently
   `USD Coin` v2). Passing the wrong domain makes the facilitator reject with
   `missing_eip712_domain`.
3. **Retry the same POST with the `PAYMENT-SIGNATURE` header** (base64-encoded
   payment payload). Two response shapes exist:
   - **HTTP 200** (sync path): `{ success: true, paymentTxid, claimTxid, settlement: {...} }`
   - **HTTP 202** (async path, the default): `{ success: true, claimPending: true, cid, paymentTxid }`
     — the USDC settlement happens with this response; the BCH pin claim continues
     in the background. Poll `GET /ipfs/claim-status/<cid>` until `status` is
     `settled` (typically ~10–60 s) and read `claimTxid`.
4. **Verify the receipt** — the pin claim is a real BCH transaction: the `claimTxid`
   OP_RETURN embeds your `paymentTxid` + CID, and it spends the pool payment output
   (proof-of-burn). Anyone can check it on a BCH explorer without contacting us.
   Optional: `GET https://free-bch.fullstack.cash/ipfs/pin-status/<cid>` (may 404
   briefly until the pool service indexes the mined claim — 404 there means
   "not yet indexed", not "failed").

### Real example responses (production, 2026-12-23)

402 `PAYMENT-REQUIRED` (decoded, trimmed):

```json
{
  "x402Version": 2,
  "accepts": [{
    "scheme": "exact",
    "network": "eip155:8453",
    "amount": "11267",
    "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "payTo": "0x91Cc0C97dfe1F719fEe475f678aEaF0f20686aC4",
    "maxTimeoutSeconds": 600,
    "extra": { "name": "USD Coin", "version": "2" }
  }]
}
```

202 (after `PAYMENT-SIGNATURE`):

```json
{
  "success": true,
  "claimPending": true,
  "cid": "bafkreifiztp5z7a3e3kyxh62agjdovcayqrync2fz3zjnaht6eivwku4au",
  "paymentTxid": "377dc990a26cdaf9360cbee8ed4b2a45dad3e77528ef68f893ffbad35a5ca63f",
  "x402": { "payer": "0x0586…3aA0", "facilitator": "cdp", "amountAtomic": "11267", "amountUsdc": 0.011267 }
}
```

`GET /ipfs/claim-status/<cid>` once settled:

```json
{
  "status": "settled",
  "cid": "bafkreifiztp5z7a3e3kyxh62agjdovcayqrync2fz3zjnaht6eivwku4au",
  "paymentTxid": "377dc990a26cdaf9360cbee8ed4b2a45dad3e77528ef68f893ffbad35a5ca63f",
  "claimTxid": "0b0cb3f1be1147933deee62630df47cf08f82263a6cbbd7565a5a5c0e3b58f25"
}
```

## Failure and recovery semantics (idempotency)

- **Failures do not settle USDC.** If the request returns 4xx/422 (e.g. 402 unpaid,
  409 unstaged), your payment was never taken — retry safely.
- **409 `CID_NOT_STAGED` means: upload first.** The service quotes the bytes it
  actually holds. Body: `{ success: false, status: 409, code: "CID_NOT_STAGED",
  message: "CID … is not staged (size unknown) — POST /ipfs/upload first, then request
  a quote. No payment taken." }` — do **not** retry blindly; upload then re-quote.
- **Retrying a paid request for the same CID never double-charges.** Re-POST
  `{cid, filename}` **without** a payment header while a claim is pending/settled
  (within the dedupe TTL, ~2 h): you get **200** with `claimPending: true` and the
  existing `paymentTxid`/`claimTxid` echoed — no new payment, no new 402.
- **After a paid 202/200, never re-send the payment on a connection error.**
  If your client gets `ECONNRESET`/timeout **after** sending `PAYMENT-SIGNATURE`: do not
  re-pay. Query `GET /ipfs/claim-status/<cid>` first; if the record exists it will be
  `pending` or `settled` and the claim continues in the background. If there is a record
  with a `paymentTxid` but `status: "failed"` (claim-phase failure), re-POST
  `{cid, filename}` without payment — the ledger keeps `paymentTxid` and never
  re-charges; the claim gets retried from the stored payment. If claim-status returns
  404 (no record), the payment never landed — the safe retry is a fresh 402 → sign → POST.
  (Never call the old `pin-claim-file`/`pin-claim` re-run path with a new payment; the
  service's own dedupe/claim-status is the source of truth.)
- **Replayed payment references are rejected** (402) — one payment reference = one
  settlement; the unique-reference ledger index enforces it.
- **Expiry and renewal:** one pin claim = **at least one year** of storage. After that,
  renew by issuing a **new paid pin claim for the same CID** (same flow: 402 → sign →
  POST). Claims remain verifiable on-chain forever; storage commitment is per-year.
  There is no auto-renewal and no subscription — you renew explicitly.
- **Idempotency expectations for retries:** POST is idempotent per (cid, payment
  reference). Retrying the paid POST with the same `PAYMENT-SIGNATURE` is safe until
  the reference settles; after settlement the ledger rejects a replay. Retrying the
  unpaid quote POST is free and always returns a fresh 402.

## Gotchas

- The 402 terms live in the `PAYMENT-REQUIRED` **header** (base64 JSON), not the body.
  If a proxy duplicates the header (two identical lines), decode the **first** one.
- `amount` is in USDC atomic units (6 decimals): `10000` = 0.01 USDC.
- The stager pays the BCH side from its own wallet — you never need BCH.
- Small files hit the 0.01 USDC minimum; the quote in the 402 is authoritative.
- Probe recipe (directory/monitoring use): `POST /ipfs/generatePinClaim` with an
  **empty JSON body** returns 402 with full payment metadata without staging anything.
  A valid body with an unstaged CID returns **409** (deliberate — see above). The
  route is POST-only (HEAD/GET → 405). `resource.url` in the 402 is `https://` in
  production.

## Reference client

Full working client (manifest → 402 → sign → retry → receipts) is in the
`ipfs-file-stager` repo: `examples/x402-pin-client.mjs`, plus an end-to-end canary
`npm run canary:x402`. The reference client fails closed: it never treats a non-2xx
as success.
